'use strict';

/**
 * mimir-agent-tools.js — исполнение инструментов агента Мимира.
 *
 * ── Зачем отдельный слой ─────────────────────────────────────────────────
 * Модель не должна получать весь JSON сервисов: на тендере с 63 документами
 * и 120 позициями ДВ один «полный» ответ съедает контекст до первого вопроса.
 * Поэтому каждый инструмент здесь — не прокси к базе, а ВЫЖИМКА: только то,
 * по чему модель принимает решение. Полные данные остаются в сервисах.
 *
 * ── Правила, которые нельзя нарушать при доработке ───────────────────────
 * 1. Цифры не выдумываются. Нет данных — так и пишем: «не найдено».
 * 2. Значения в SQL — только через $1..$n. Никакой конкатенации значений:
 *    модель приносит строки из документов, и это недоверенный ввод.
 * 3. SSoT не дублируется. Заработок считается `lib/worker-finances`,
 *    контекст тендера — `mimir-chat`, доступ к БД — `mimir-schema`.
 *    Если здесь появится своя формула ФОТ, она разойдётся с оригиналом.
 *    Цена и позиции ТКП — `tkp-ai-draft`, письмо и номер — `correspondence`.
 * 4. Запись по умолчанию НЕ выполняется: инструмент отвечает заявкой
 *    `requires_confirm`, а действие делает РП (см. D-175, D-304).
 *    Все write-инструменты из `WRITE_TOOLS` реализованы и входят в
 *    `IMPLEMENTED_WRITE_TOOLS`, то есть исполняются после нажатия «Применить».
 *    `preview_tkp`, `preview_calc`, `diff_customer_xlsx`, `list_tkp`,
 *    `open_tkp` — не запись вовсе: только чтение.
 *
 *    ── Почему не осталось «не реализованных» (F-3, 18.11.2026) ──────────
 *    `edit_finance`, `attach_to_card`, `make_excel`, `make_report` раньше
 *    отвечали `requires_confirm`, и после нажатия «Применить» чат писал
 *    «Подтверждено», хотя не делалось ничего. Это прямая ложь РП. Теперь у
 *    каждого есть реальный конвейер, а `NOT_IMPLEMENTED_WRITE_TOOLS` пуст:
 *    честного «сделайте вручную» больше не нужно — инструмент делает сам.
 *
 * ── Формат ответа ────────────────────────────────────────────────────────
 * executeTool всегда отдаёт строку: либо выжимку для модели, либо
 * «не удалось: причина». Ошибка не маскируется пустым результатом —
 * иначе модель примет «нет доступа» за «нет данных» и сочинит цифру.
 */

const fs = require('fs');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const workerFinances = require('../lib/worker-finances');
// Единый формат ошибок с кодом (01.12.2026): fail/notFound/noAccess.
const { fail } = require('./tool-error');
const mimirChat = require('./mimir-chat');
const mimirSchema = require('./mimir-schema');
const aiProvider = require('./ai-provider');

/** Потолок выжимки. Больше — контекст распухает и модель теряет начало. */
/**
 * Лимиты вывода инструментов.
 *
 * ── Почему разделены (15.12.2026, требование заказчика) ──────────────────
 * Был один `MAX_OUT = 3000` на ВСЁ. Замер на проде: средний документ — 25 515
 * символов, максимум 500 000; `read_file` отдавал 3000, то есть 0,6 % файла,
 * и модель об этом не знала. Из 4272 документов 2589 длиннее 3000 символов.
 *
 * Теперь два лимита:
 *   • список/сводка — короткая выжимка достаточна (12 тыс.);
 *   • документ — крупно (60 тыс. за вызов), остальное дочитывается offset.
 */
const MAX_LIST_OUT = parseInt(process.env.MIMIR_LIST_OUT_CHARS || '12000', 10);
/** Сколько символов отдаём за один вызов read_file (дочитывание — по offset). */
const MAX_DOC_OUT = parseInt(process.env.MIMIR_DOC_OUT_CHARS || '60000', 10);
/** Старое имя оставлено для совместимости вызовов: это лимит списков. */
const MAX_OUT = MAX_LIST_OUT;
/** Страниц PDF в режиме image: каждая ~200–500 КБ base64. */
const MAX_PAGES = 10;
/** DPI рендера страниц: читаемо для схем и штампов, но не 5 МБ на страницу. */
const PAGES_DPI = 110;
/**
 * Потолок base64 на одну картинку/страницу — 15 МБ.
 * Ровно столько же в бюджете vision у роута (`VISION_MAX_BASE64_MB`,
 * src/routes/mimir_chat_api.js). Отдать больше нельзя: провайдер ответит
 * ошибкой размера, и весь ход пропадёт вместе с ответом.
 */
const MAX_IMAGE_BASE64 = 15 * 1024 * 1024;
/** Длинная сторона PNG после нормализации: штампы читаемы, а вес вменяем. */
const IMAGE_MAX_EDGE = 2400;
/** Расширение → mime скана. Нет в таблице — ветка изображений не применяется. */
const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff'
};

// ═══════════════════════════════════════════════════════════════════════════
// ПРАВА ДОСТУПА
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Роли с полным доступом ко всем объектам (пункт a6-roles плана).
 *
 * ── Зачем (18.11.2026) ──────────────────────────────────────────────────
 * Требование: «ТО видит ВСЕ тендеры, работы, заявки. РП — только свои и
 * дежурные». До правки полный доступ давало ТОЛЬКО дежурство, поэтому у
 * HEAD_TO (id 3460) на проде из 31 активного тендера было видно 2. Хуже:
 * правила разъезжались — `get_work` по чужой работе 1943 у ТО проходил, а
 * `get_invoices` по той же работе отвечал отказом, потому что ветку работы
 * видел только PM-ограничение.
 *
 * Обоснование состава: это те же роли, что в роуте
 * (`src/routes/mimir_chat_api.js`, SEE_ALL_ROLES), в `pm-duty.js:29`
 * (`PM_ROLES`) и в `works.js`, где ограничение по владельцу стоит только для
 * `PM`. Список обязан совпадать с роутом: расхождение даёт худший дефект, чем
 * отсутствие проверки — «вижу объект в списке, но инструмент отказывает».
 *
 * ВАЖНО: полный доступ НЕ распространяется на чужие ЛИЧНЫЕ черновики
 * (`tkp_quick_sessions` без `tender_id` и `parent_work_id`) — это личные
 * наброски, их отдаёт только автор (и ADMIN). Поэтому в `assertSessionWrite`
 * список проверяется ПОСЛЕ отсечения черновиков без объекта.
 */
/**
 * Роли с полным доступом — из ЕДИНОГО источника (15.12.2026).
 *
 * Раньше список жил копией здесь и в `mimir_chat_api.js`. Копии разошлись
 * по смыслу: `mimir-data.js` не включал `TO`, а чат включал — одно лицо
 * получало разные ответы. Теперь один список в `mimir-access.js`.
 *
 * ВАЖНО: полный доступ НЕ распространяется на чужие ЛИЧНЫЕ черновики
 * (`tkp_quick_sessions` без `tender_id` и `parent_work_id`) — это личные
 * наброски, их отдаёт только автор (и ADMIN). Поэтому в `assertSessionWrite`
 * список проверяется ПОСЛЕ отсечения черновиков без объекта.
 */
const access = require('./mimir-access');
const SEE_ALL_ROLES = access.SEE_ALL_ROLES;

/** Полный доступ по роли. Роль сравнивается в верхнем регистре. */
function seesAllObjects(user) {
  return access.seesAll(user && user.role);
}

// ═══════════════════════════════════════════════════════════════════════════
// ФОРМАТИРОВАНИЕ
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Нужно ли подтверждение РП для этого вызова инструмента.
 *
 * Для `crm_call` признак «инструмент в WRITE_TOOLS» неверен: он умеет и
 * чтение (GET), и запись (PUT/POST). Спрашивать подтверждение на каждый
 * `crm_call` нельзя — «покажи график оплат» стало бы карточкой «Подтвердить?».
 *
 * Поэтому решает САМО действие манифеста:
 *   • запись (write: true) → подтверждение;
 *   • чтение → нет;
 *   • неизвестный id → подтверждение (fail-closed).
 *
 * @param {string} name — имя инструмента
 * @param {object} args — его аргументы
 * @returns {boolean}
 */
function isWriteCall(name, args) {
  if (String(name) !== 'crm_call') return WRITE_TOOLS.has(String(name));
  const a = args || {};
  const id = String(a.id || '');
  const path = String(a.path || '').trim();
  try {
    const manifest = require('./mimir-crm-manifest');
    let entry = id ? manifest.getEntry(id) : null;
    if (!entry && path) {
      // crm_call по прямому пути (без id): ищем в каталоге. Раньше такой
      // вызов считался записью — GET через path давал ложную «служебную
      // проверку» (дефект 17.12.2026: поиск по складу маркетплейса).
      const method = String(a.method || 'GET').toUpperCase();
      entry = manifest.findByPath(method, path);
    }
    if (!entry) {
      // Без id и без пути, но с явным методом: GET/PUT/POST решаем по методу.
      if (!id && !path && a.method) {
        const m = String(a.method).toUpperCase();
        return m !== 'GET' && m !== 'HEAD';
      }
      return true;              // неизвестное действие — спрашиваем
    }
    return entry.write === true;
  } catch (_) {
    return true;                          // манифест не загрузился — спрашиваем
  }
}

/**
 * Прочитать файл из каталога беседы: `doc:N`, `agent:путь`, `chat:N`.
 *
 * ── Зачем отдельный путь (15.12.2026) ──────────────────────────────────
 * `read_file` искал документ по ИМЕНИ внутри объекта. В личном чате объекта
 * нет — поэтому инструмент отвечал «укажи tender_id» на любой запрос, а
 * загруженный РП файл вообще не существовал на диске (удалялся в finally).
 *
 * Здесь читаем по источнику и ДОЧИТЫВАЕМ: документ на 500 тыс. символов
 * отдаётся частями по `limit`, пока не придёт «[документ прочитан полностью]».
 * Обрезки без адреса продолжения нет — требование заказчика «не обрезать».
 *
 * Права: doc → assertTenderAccess по объекту документа; agent/chat →
 * папка принадлежит пользователю (путь уже собран под его uid).
 *
 * @param {object} db
 * @param {object} user
 * @param {object} a — аргументы инструмента (id, offset, limit, mode, pages)
 * @param {'doc'|'agent'|'chat'} source
 * @returns {Promise<string>}
 */
async function readFromCatalog(db, user, a, source) {
  const chatFiles = require('./mimir-chat-files');
  const rawId = String(a.id == null ? '' : a.id).trim();

  let entry = null;
  try {
    if (source === 'doc') {
      const docId = Number(rawId.replace(/^doc:/i, '')) || 0;
      if (!docId) return 'не удалось: для source=doc нужен id (число из каталога, например doc:4725)';
      // Права: документ принадлежит объекту — проверяем доступ к нему.
      const row = (await db.query(
        'SELECT id, tender_id, work_id, original_name, correspondence_id FROM documents WHERE id = $1',
        [docId]
      ).catch(() => ({ rows: [] }))).rows[0];
      if (!row) return 'не найдено: документа #' + docId + ' нет';
      const acc = await assertTenderAccessFor(db, user, Number(row.tender_id) || null);
      if (!acc.ok) return 'нельзя: ' + (acc.error || 'нет доступа к этому документу');
      entry = { source: 'doc', source_id: String(docId), name: String(row.original_name || 'документ') };
    } else {
      // agent / chat: строка каталога ищется по id беседы, чтобы путь и
      // владелец не собирались из аргументов модели (иначе можно попросить
      // чужой файл, зная имя).
      const idNum = Number(rawId.replace(/^(agent|chat):/i, '')) || 0;
      if (!idNum) return 'не удалось: для source=' + source + ' нужен id из каталога';
      const row = (await db.query(
        `SELECT id, user_id, source, source_id, name FROM mimir_chat_files WHERE id = $1`,
        [idNum]
      ).catch(() => ({ rows: [] }))).rows[0];
      if (!row) return 'не найдено: файла #' + idNum + ' нет в каталоге';
      const owner = Number(row.user_id) || 0;
      const me = Number(user && user.id) || 0;
      const canAll = String((user && user.role) || '') === 'ADMIN' || seesAllObjects(user);
      if (owner && owner !== me && !canAll) return 'нельзя: файл из чужой беседы';
      entry = {
        source: String(row.source || source),
        source_id: String(row.source_id || ''),
        name: String(row.name || 'файл')
      };
    }
  } catch (e) {
    return 'не удалось: каталог файлов недоступен (' + String(e.message || '').slice(0, 120) + ')';
  }

  const got = await chatFiles.readSourceText(db, entry);
  if (!got.ok) {
    if (got.emptyText) {
      // Скан без текста: отдаём страницы картинками по тому же id.
      if (String(a.mode || '').toLowerCase() === 'pages') {
        return 'не удалось: у файла нет текстового слоя — открой страницы через '
          + 'read_file(source=' + source + ', id=' + rawId + ', mode=pages) '
          + 'после распознавания, либо приложи файл заново';
      }
      return 'не удалось: ' + (got.error || 'текста нет') + ' (' + got.name + ')';
    }
    return 'не удалось: ' + (got.error || 'файл не прочитан');
  }

  const text = String(got.text || '');
  const offset = Math.max(0, Number(a.offset) || 0);
  // D-580 (WP2-2.7): зажимаем limit сервером до MAX_DOC_OUT — модель просила
  // limit=3 500 000 и тащила в контекст документ целиком (класс «3,5 млн
  // символов»). Читать так — только постранично по offset.
  const limit = Math.min(MAX_DOC_OUT, Number(a.limit) > 0 ? Number(a.limit) : MAX_DOC_OUT);
  const page = sliceWithCursor(text, offset, limit);
  const label = got.name || entry.name || 'файл';

  let out = '«' + label + '», текст: всего ' + page.total + ' символов, '
    + 'показано ' + page.body.length + ' с позиции ' + offset + '.\n' + page.body;
  if (page.next == null) {
    out += '\n[документ прочитан полностью]';
  } else {
    out += '\n…[не конец: продолжение — read_file(source=' + source
      + ', id=' + rawId + ', offset=' + page.next + ')]';
  }
  return out;
}

/**
 * Поиск по всем файлам беседы (и, при scope=all, по документам объекта).
 *
 * ── Зачем (15.12.2026) ─────────────────────────────────────────────────
 * Требование заказчика: «читала не все подряд, а только то, что ей нужно».
 * Без поиска единственный способ найти цифру — прочитать весь комплект,
 * что и давало 37 повторов `find_in_document` в одном ходе.
 *
 * Возвращает адрес (`source:id`) и смещение — сразу можно читать точное
 * место через `read_file`, не перечитывая файл.
 *
 * @param {object} db
 * @param {object} user
 * @param {{query:string, scope?:string, limit?:number, context?:number, tender_id?:number, pre_tender_id?:number}} args
 * @returns {Promise<string>}
 */
async function searchFiles(db, user, args) {
  const a = args || {};
  const query = String(a.query || '').trim();
  if (query.length < 2) return 'не удалось: запрос короче 2 символов — найдётся всё подряд';

  const limit = Math.min(100, Math.max(1, Number(a.limit) || 20));
  const ctx = Math.min(2000, Math.max(400, Number(a.context) || 400));
  const needle = query.toLowerCase();

  const hits = [];   // { ref, name, offset, frag, source }
  let scanned = 0;

  const pushHits = (text, refBase, name, source) => {
    const hay = String(text || '').toLowerCase();
    if (!hay) return;
    scanned += 1;
    let from = 0;
    while (hits.length < limit * 4) {
      const at = hay.indexOf(needle, from);
      if (at < 0) break;
      const start = Math.max(0, at - ctx);
      const end = Math.min(hay.length, at + needle.length + ctx);
      hits.push({
        ref: refBase,
        name,
        source,
        offset: start,
        at,
        frag: String(text).slice(start, end).replace(/\s+/g, ' ').trim()
      });
      from = at + needle.length;
      if (from >= hay.length) break;
    }
  };

  // ── Файлы беседы ─────────────────────────────────────────────────────
  // Беседа приходит из роута (`__conversationId`), а не от модели: она не
  // должна уметь искать по чужой беседе, подставив id.
  const chatFilesSvc = require('./mimir-chat-files');
  let files = [];
  try {
    const convId = Number(a.__conversationId) || 0;
    if (convId) files = await chatFilesSvc.listFiles(db, convId, { limit: 200 });
  } catch (_) { files = []; }

  for (const f of files) {
    if (hits.length >= limit * 4) break;
    if (f.source === 'doc' && f.head && !f.chars) continue;
    try {
      const got = await chatFilesSvc.readSourceText(db, f);
      if (got && got.ok) pushHits(got.text, f.ref, f.name, f.source);
    } catch (_) { /* файл не прочитан — пропускаем */ }
  }

  // ── 2. Документы объекта (scope=all) ────────────────────────────────
  const scope = String(a.scope || 'chat').toLowerCase();
  if (scope === 'all') {
    // 2a. Текст документов карточки (ocr_text)
    // 2b. Текст общей папки (shared_drive_ocr, status='done') — без этого
    //     поиск по фразам «21.10.60...» не видел документы на шаре.
    try {
      const or = await db.query(
        `SELECT rel_path, ocr_text FROM shared_drive_ocr
          WHERE status = 'done' AND ocr_text ILIKE '%' || $1 || '%'
          LIMIT 20`, [query]
      ).catch(() => ({ rows: [] }));
      for (const r of (or.rows || [])) {
        if (hits.length >= limit * 4) break;
        pushHits(r.ocr_text, 'shared_drive:' + r.rel_path, String(r.rel_path).split('/').pop() || 'файл', 'shared_drive');
      }
    } catch (_) { /* OCR-таблицы нет — пропускаем */ }
    const ref = refOf(a);
    try {
      // Права на объект. `assertTenderAccessFor` принимает (db, user, tenderId);
      // при заявке без тендера проверяем тендер цепочки, если он есть.
      const chainTender = Number(ref.tender_id) || 0;
      if (chainTender) {
        const acc = await assertTenderAccessFor(db, user, chainTender);
        if (!acc.ok) {
          return 'нельзя: ' + (acc.error || 'нет доступа к объекту');
        }
      }
      {
        const rows = (await db.query(
          `SELECT id, original_name, ocr_text FROM documents
            WHERE (tender_id = $1 OR work_id = $2 OR correspondence_id = (
                     SELECT email_id FROM pre_tender_requests WHERE id = $3))
              AND ocr_text IS NOT NULL
            LIMIT 200`,
          [Number(ref.tender_id) || null, Number(ref.work_id) || null, Number(ref.pre_tender_id) || null]
        ).catch(() => ({ rows: [] }))).rows;
        for (const r of rows) {
          if (hits.length >= limit * 4) break;
          pushHits(r.ocr_text, 'doc:' + r.id, String(r.original_name || 'документ'), 'doc');
        }
      }
    } catch (_) { /* объект не задан — только файлы чата */ }
  }

  if (!hits.length) {
    return 'В файлах' + (scope === 'all' ? ' и документах объекта' : ' беседы')
      + ' совпадений по «' + query + '» не найдено'
      + (scanned ? ' (просмотрено файлов: ' + scanned + ')' : '');
  }

  // Ранжирование: точное число/шифр важнее случайной подстроки.
  const isExact = (h) => String(h.frag).toLowerCase().includes(needle);
  hits.sort((x, y) => (Number(isExact(y)) - Number(isExact(x))) || (x.offset - y.offset));

  const shown = hits.slice(0, limit);
  const out = ['Найдено совпадений: ' + hits.length
    + (hits.length >= limit * 4 ? '+' : '') + ' в ' + scanned + ' файлах:'];
  shown.forEach((h, i) => {
    out.push('\n[' + (i + 1) + '] ' + h.ref + ' «' + h.name.slice(0, 80) + '» '
      + '(смещение ' + h.offset + ')\n…' + h.frag + '…');
  });
  if (hits.length > shown.length) {
    out.push('\n…[показаны первые ' + shown.length + '; уточни запрос или добавь limit]');
  }
  out.push('\nЧитать точное место: read_file(source=..., id=..., offset=...).');
  return out.join('\n');
}

/**
 * Обрезать текст до лимита с явным маркером остатка.
 * Молчаливый обрез опасен: модель считает, что список закончился.
 *
 * ── Адрес продолжения (15.12.2026) ──────────────────────────────────────
 * Раньше маркер говорил «ещё N символов» и не подсказывал, ЧТО делать.
 * Модель видела хвост и всё равно считала данные неполными. Теперь маркер
 * содержит смещение: следующий вызов read_file с offset=N дочитает остаток.
 */
function clip(text, limit) {
  const s = String(text == null ? '' : text);
  const lim = Number(limit) > 0 ? Number(limit) : MAX_LIST_OUT;
  if (s.length <= lim) return s;
  return s.slice(0, lim)
    + '\n…[обрезано: показано ' + lim + ' из ' + s.length
    + ' символов. Продолжение — тот же вызов с offset=' + lim + ']';
}

/**
 * Отдать кусок текста с честным маркером продолжения.
 * Используется `read_file`: документ читается частями, а не обрезается.
 *
 * @param {string} text — полный текст
 * @param {number} offset — с какого символа
 * @param {number} limit — сколько символов
 * @returns {{body:string, next:number|null, total:number}}
 */
function sliceWithCursor(text, offset, limit) {
  const s = String(text == null ? '' : text);
  const total = s.length;
  const start = Math.max(0, Math.min(Number(offset) || 0, total));
  const lim = Number(limit) > 0 ? Number(limit) : MAX_DOC_OUT;
  const body = s.slice(start, start + lim);
  const next = start + body.length;
  return { body, next: next < total ? next : null, total };
}


/**
 * Найти позицию ДВ по id / номеру / имени (пакет F).
 *
 * Модель часто шлёт `1` или «поз.1», а в ведомости id — `p1` или составной
 * `p1_pump`. Точное сравнение `=== '1'` ломалось (аудит conv 1213).
 * Порядок: точный id → pN / составной pN_* → 1-based индекс → имя.
 *
 * @param {Array<object>} positions
 * @param {string|number} raw
 * @returns {object|null}
 */
function resolvePositionRef(positions, raw) {
  const list = Array.isArray(positions) ? positions : [];
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  // 1) Точное совпадение id — всегда первым. `p1-2` существует буквально,
  // значит его нельзя путать с «позиция 1».
  let hit = list.find((p) => String(p && p.id) === s);
  if (hit) return hit;
  // 2) Совпадение по имени — тоже раньше номеров: «СО 2203» однозначно.
  const low = s.toLowerCase();
  hit = list.find((p) => p && p.name && String(p.name).toLowerCase() === low);
  if (hit) return hit;

  const m = /^(?:p|поз\.?|позиция|#)?\s*(\d+)(?:[-\s](\d+))?$/i.exec(s);
  if (m) {
    const want = Number(m[1]);
    const suffix = m[2] != null ? Number(m[2]) : null;
    // 3) `p1-2` — полный id с суффиксом: ищем буквально.
    //    Раньше `/^p(\d+)(?:_|$)/` не понимал дефис, и «удали 4» промахивалось
    //    мимо `p4-2` в блок «работы по услугам» (p4). Мимир удалял не ту
    //    строку, а РП видел «удалено» и не понимал, почему набор не сходится.
    if (suffix != null) {
      hit = list.find((p) => String((p && p.id) || '') === 'p' + want + '-' + suffix);
      if (hit) return hit;
      hit = list.find((p) => {
        const mm = /^p(\d+)[-_](\d+)$/i.exec(String((p && p.id) || ''));
        return mm && Number(mm[1]) === want && Number(mm[2]) === suffix;
      });
      if (hit) return hit;
    }
    // 4) Точный `pN` — без суффиксов. `p4` существует как самостоятельный id,
    //    поэтому он в приоритете над составными.
    hit = list.find((p) => String((p && p.id) || '') === 'p' + want);
    if (hit) return hit;
    // 5) Номер строки в том порядке, что видит РП. Это последний рубеж:
    //    раньше он срабатывал РАНЬШЕ составных id, и «удали 4» попадало в
    //    чужую строку. Теперь — только если явных совпадений не нашлось.
    const byIdx = list[want - 1];
    if (byIdx) return byIdx;
  }

  return list.find((p) => p && p.name
    && String(p.name).toLowerCase().indexOf(low) >= 0) || null;
}

/** Отказ make_excel + запрет подмены сметы через write_agent_file (аудит 1252). */
function makeExcelFail(reason) {
  const why = String(reason == null ? 'ошибка' : reason).replace(/^не удалось:\s*/i, '');
  return 'не удалось: ' + why
    + '. Смету/ДВ/МТР НЕЛЬЗЯ подменять через write_agent_file — это не смета CRM '
    + 'и не файл с формулами. Исправь причину и снова вызови make_excel.';
}

/**
 * Число с русской записью: пробел между разрядами, запятая в дробях.
 *
 * Своё форматирование, а не toLocaleString('ru-RU'): на Node со small-icu
 * (частая сборка на серверах) локаль молча падает в en-US, и модель читает
 * «1,000,000» — то есть миллион как единицу с дробью. Здесь результат
 * одинаков на любой сборке.
 *
 * @param {number} v
 * @param {number} digits — максимум знаков после запятой
 * @param {boolean} group — разделять разряды
 */
function fmtNum(v, digits, group) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const max = digits == null ? 2 : Math.max(0, Math.min(20, digits));
  // Округление до max знаков, затем снятие хвостовых нулей.
  let s = Math.abs(n).toFixed(max);
  if (s.indexOf('.') >= 0) s = s.replace(/\.?0+$/, '');
  let [int, frac] = s.split('.');
  if (group !== false) int = int.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const body = frac ? int + ',' + frac : int;
  return (n < 0 ? '-' : '') + body;
}

/** Деньги: без «₽ 1.2e7» и без потери копеек на мелких суммах. */
function money(v) {
  if (v == null || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return fmtNum(n, 2) + ' ₽';
}

/** Число без валюты (часы, дни, штуки). */
function num(v, digits) {
  return fmtNum(v, digits == null ? 2 : digits);
}

/**
 * Дата без времени: в выжимке время только мешает.
 * Для Date берём локальные части, а не toISOString: иначе полночь по
 * Москве превращается в предыдущий день.
 */
function d(v) {
  if (!v) return '—';
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return '—';
    const p = (x) => String(x).padStart(2, '0');
    return v.getFullYear() + '-' + p(v.getMonth() + 1) + '-' + p(v.getDate());
  }
  const s = String(v);
  return s.length >= 10 ? s.slice(0, 10) : s;
}

/** Первая непустая строка из набора — для названий, которые бывают в разных колонках. */
function firstOf() {
  for (let i = 0; i < arguments.length; i++) {
    const v = arguments[i];
    if (v != null && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}

/**
 * Строка «Label: значение», пустые значения не печатаем.
 * Числа приводим здесь же: иначе JS напечатает их через точку («12.5»),
 * и в одном ответе окажутся две разные записи дробей.
 */
function line(label, value) {
  if (value == null) return '';
  const s = typeof value === 'number' ? fmtNum(value, 2) : String(value).trim();
  if (!s || s === '—') return '';
  return label + ': ' + s;
}

/** Склеить непустые строки. */
function joinLines(arr) {
  return arr.filter(Boolean).join('\n');
}

/**
 * Можно ли трогать ДЕНЬГИ этой сессии.
 *
 * ── Канон (04.12.2026, правка заказчика) ────────────────────────────────
 * Анализ и просчёт — РАЗНЫЕ конвейеры:
 *   анализ:   intake → read → clarify → dv → tech → decision
 *   просчёт:  calc_plan → calc_smeta → done
 * Анализ закрывается решением «подаём» (stage=done) и денег не содержит.
 * Смета собирается только после перехода карточки в просчёт.
 *
 * ── Какой дефект это закрывает ──────────────────────────────────────────
 * `run_calc` проверял только права и НЕ смотрел стадию. У РП сессия могла
 * стоять в `dv` (объёмы, анализ открыт), он говорил «посчитай» — и получал
 * смету по незавершённому разбору, с записанными в карточку деньгами.
 * То же у `edit_finance`, `edit_estimate`, `finalize_calc` и
 * `save_to_card(kind='calc')`.
 *
 * ── Два условия, а не одно ──────────────────────────────────────────────
 * 1) Стадия: деньги — только в просчёте (или анализ закрыт).
 * 2) Блокирующие пробелы: смета по неполным объёмам недопустима. Раньше
 *    эта проверка жила ТОЛЬКО в `finalize_calc` — то есть до финала можно
 *    было посчитать что угодно. Теперь логика одна на все инструменты.
 *
 * @param {object} db
 * @param {string} sessionUid
 * @returns {Promise<{ok:true, stage:string, state:object}|{ok:false, message:string, code:string}>}
 */
async function assertCalcStage(db, sessionUid) {
  const uid = String(sessionUid || '').trim();
  if (!uid) return { ok: false, code: 'NO_ARG', message: 'не удалось: нужен session_uid' };

  const stageSvc = require('./mimir-tender-stages');
  let cur;
  try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
    return { ok: false, code: 'DB_READ', message: 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана') };
  }

  const stage = String(cur.stage || '');
  const state = stageSvc.normalizeState(cur.state);

  // ── 1. Стадия ───────────────────────────────────────────────────────────
  const inCalc = stageSvc.isCalcStage(stage);
  const analysisClosed = stage === 'done';
  if (!inCalc && !analysisClosed) {
    const label = stageSvc.STAGE_LABELS[stage] || stage || 'неизвестный';
    return {
      ok: false,
      code: 'WRONG_STAGE',
      message: 'нельзя: карточка на этапе «' + label + '» — анализ ещё не закрыт. '
        + 'Смета собирается только после закрытия анализа и перехода к просчёту. '
        + 'Сначала закрой объёмы, технологию и решение «подаём», потом переходи к просчёту.'
    };
  }

  // ── 2. Блокирующие пробелы ──────────────────────────────────────────────
  const open = (Array.isArray(state.gaps) ? state.gaps : [])
    .filter((g) => g && !g.resolved && !g.waived && g.blocking);
  if (open.length) {
    return {
      ok: false,
      code: 'BLOCKING_GAPS',
      message: 'нельзя: осталось ' + open.length + ' блокирующих пробел(ов) — '
        + 'смета по неполным объёмам недопустима. Закрой их (answer_gap) '
        + 'или пропусти с waive=true: '
        + open.slice(0, 5).map((g) => g.id + ' — '
          + String(g.question || g.label || '').slice(0, 40)).join('; ')
    };
  }

  return { ok: true, stage, state };
}

/** Ссылка на тендер/заявку из аргументов инструмента. */
function refOf(args) {
  const a = args || {};
  return {
    tender_id: a.tender_id ? Number(a.tender_id) : null,
    pre_tender_id: a.pre_tender_id ? Number(a.pre_tender_id) : null
  };
}

/**
 * Проверка карточки по ТЕНДЕРУ, когда сессии просчёта ещё нет.
 *
 * Что можно проверить без сессии: чек-лист (`tender_analysis_checklists`)
 * и наличие документов. Чего нельзя: позиции ДВ, МТР, бригаду, смету — они
 * живут в `tkp_quick_sessions.stage_state`. Это и сообщаем прямо, а не
 * ошибкой «объекта нет в базе».
 *
 * @param {object} db
 * @param {object} user
 * @param {number} tenderId
 * @returns {Promise<string>} JSON
 */
async function verifyTenderOnly(db, user, tenderId) {
  const acc = await assertObjectAccess(db, user, { tender_id: tenderId });
  if (!acc.ok) return 'не удалось: ' + (acc.error || 'нет доступа к тендеру');

  let checklist = { filled: 0, pending_call: 0, template: 0 };
  try {
    const card = await db.query(
      'SELECT answers FROM tender_analysis_checklists WHERE tender_id = $1', [tenderId]);
    const ans = (card.rows[0] && card.rows[0].answers) || {};
    const keys = Object.keys(ans);
    checklist.filled = keys.length;
    checklist.pending_call = keys.filter((k) => ans[k] && ans[k].pending_call).length;
    const tpl = require('./analysis-checklist');
    const template = await tpl.getTemplate(db);
    checklist.template = Array.isArray(template) ? template.length : 0;
  } catch (_) { /* карточки нет — нули честные */ }

  // ── Факт закрытия анализа (16.12.2026) ────────────────────────────────
  // Без этого «перепроверь карточку» отвечало только про чек-лист/документы,
  // и Мимир не мог доказать, что анализ закрыт. Дефект 16.12: беседа 2265
  // отчиталась «закрыл», а analysis_finalized_at был NULL.
  let analysisFacts = { analysis_finalized_at: null, decision: null, reject_reason: '', reject_preset: '' };
  try {
    const rv = await db.query(
      `SELECT decision, analysis_finalized_at, report_json
         FROM tender_rp_reviews WHERE tender_id = $1
        ORDER BY id DESC LIMIT 1`, [tenderId]);
    const row = rv.rows[0];
    if (row) {
      let rj = row.report_json || {};
      if (typeof rj === 'string') { try { rj = JSON.parse(rj); } catch (_) { rj = {}; } }
      const snap = rj.analysis_snapshot || {};
      analysisFacts = {
        analysis_finalized_at: row.analysis_finalized_at || null,
        decision: row.decision || null,
        reject_reason: String(snap.reject_reason || rj.reject_reason || ''),
        reject_preset: String(snap.reject_preset || rj.reject_preset || '')
      };
    }
  } catch (_) { /* карточки разбора ещё нет */ }

  let docs = 0;
  try {
    const d = await db.query(
      'SELECT count(*) c FROM documents WHERE tender_id = $1 AND deleted_at IS NULL', [tenderId]);
    docs = Number((d.rows[0] && d.rows[0].c) || 0);
  } catch (_) { docs = 0; }

  const warnings = [];
  if (!checklist.filled) warnings.push('карточка анализа пуста — ни одного ответа');
  if (checklist.pending_call) {
    warnings.push(checklist.pending_call + ' пунктов ждут звонка заказчику');
  }
  if (!analysisFacts.analysis_finalized_at) {
    warnings.push('анализ НЕ закрыт: analysis_finalized_at пуст — отчёт «закрыл» будет ложным');
  }
  warnings.push('сессии просчёта по тендеру ещё нет: позиции, МТР, бригаду и смету '
    + 'проверить нечего — их создаёт разбор (run_analysis)');

  return JSON.stringify({
    ok: true,
    tender_id: tenderId,
    session_uid: null,
    stage: null,
    stage_label: null,
    analysis_closed: !!analysisFacts.analysis_finalized_at,
    analysis: analysisFacts,
    positions: { total: 0, no_method: 0, no_volume: 0, no_hours: 0 },
    mtr: { total: 0, no_price: 0, removed: 0 },
    crew: { roles: 0, hours_net: null },
    visits: { count: 0, mode: null },
    checklist,
    documents: docs,
    smeta_ready: false,
    gaps: 0,
    warnings,
    message: 'Карточка тендера #' + tenderId + ': ответов ' + checklist.filled
      + ' из ' + checklist.template + ', документов ' + docs
      + '. Анализ ' + (analysisFacts.analysis_finalized_at
        ? 'закрыт (' + analysisFacts.decision + ')'
        : 'НЕ закрыт')
      + '. Сессии просчёта нет — считает разбор.'
  });
}

/**
 * Найти файл по источнику для чтения (текст/страницы).
 *
 * Тот же набор источников, что у `send_file`, но задача другая: здесь нужен
 * ФАЙЛ НА ДИСКЕ для извлечения текста или рендера страниц, а не ссылка для
 * скачивания. Поэтому возвращаем абсолютный путь.
 *
 * @param {object} db
 * @param {object} a — аргументы инструмента
 * @param {string} source — payment_invoice | document | doc_registry | email_attachment | call | upload_path
 * @returns {Promise<{ok:true, abs:string, label:string}|{ok:false, error:string}>}
 */
async function locateFileForRead(db, a, source, user) {
  const src = String(source || '').toLowerCase();
  let pathRaw = null;
  let label = 'файл';

  if (src === 'payment_invoice') {
    const id = Number(a.id || a.payment_id) || 0;
    if (!id) return { ok: false, error: 'не удалось: нужен id платежа' };
    const r = await db.query(
      `SELECT id, file_path, file_name, pp_file_path, pp_file_name
         FROM payment_invoices WHERE id = $1`, [id]).catch(() => ({ rows: [] }));
    if (!r.rows[0]) return { ok: false, error: 'не найдено: платежа #' + id + ' нет' };
    const row = r.rows[0];
    const usePp = String(a.which || '').toLowerCase() === 'pp'
      || (!a.which && row.pp_file_path);
    pathRaw = usePp ? row.pp_file_path : row.file_path;
    label = (usePp ? row.pp_file_name : row.file_name) || 'файл платежа #' + id;
    if (!pathRaw) {
      return { ok: false, error: 'не найдено: у платежа #' + id + ' файл '
        + (usePp ? 'платёжки' : 'счёта') + ' не приложен — читать нечего' };
    }
  } else if (src === 'document') {
    const id = Number(a.id || a.document_id) || 0;
    if (!id) return { ok: false, error: 'не удалось: нужен id документа' };
    const r = await db.query(
      `SELECT id, filename, original_name, file_path, storage_path
         FROM documents WHERE id = $1`, [id]).catch(() => ({ rows: [] }));
    if (!r.rows[0]) return { ok: false, error: 'не найдено: документа #' + id + ' нет' };
    pathRaw = r.rows[0].file_path || r.rows[0].storage_path;
    label = r.rows[0].original_name || r.rows[0].filename || 'документ #' + id;
    if (!pathRaw) return { ok: false, error: 'не найдено: у документа #' + id + ' путь не заполнен' };
  } else if (src === 'doc_registry') {
    const id = Number(a.id) || 0;
    if (!id) return { ok: false, error: 'не удалось: нужен id записи реестра' };
    const r = await db.query(
      `SELECT id, doc_type, doc_number, attachments, original_path_url
         FROM doc_registry WHERE id = $1`, [id]).catch(() => ({ rows: [] }));
    if (!r.rows[0]) return { ok: false, error: 'не найдено: записи реестра #' + id + ' нет' };
    const row = r.rows[0];
    try {
      const arr = typeof row.attachments === 'string'
        ? JSON.parse(row.attachments) : row.attachments;
      if (Array.isArray(arr) && arr.length) {
        pathRaw = arr[0] && (arr[0].path || arr[0].url || arr[0].file_path);
      }
    } catch (_) { pathRaw = null; }
    pathRaw = pathRaw || row.original_path_url;
    label = String(row.doc_type || 'документ') + ' #' + (row.doc_number || id);
    if (!pathRaw) return { ok: false, error: 'не найдено: у записи реестра #' + id + ' вложений нет' };
  } else if (src === 'email_attachment') {
    const id = Number(a.id) || 0;
    if (!id) return { ok: false, error: 'не удалось: нужен id вложения' };
    const r = await db.query(
      `SELECT id, filename, stored_path, file_path FROM email_attachments WHERE id = $1`,
      [id]).catch(() => ({ rows: [] }));
    if (!r.rows[0]) return { ok: false, error: 'не найдено: вложения #' + id + ' нет' };
    pathRaw = r.rows[0].stored_path || r.rows[0].file_path;
    label = r.rows[0].filename || 'вложение #' + id;
    if (!pathRaw) return { ok: false, error: 'не найдено: у вложения #' + id + ' путь не заполнен' };
  } else if (src === 'call') {
    const id = Number(a.id) || 0;
    if (!id) return { ok: false, error: 'не удалось: нужен id звонка' };
    const r = await db.query(
      `SELECT id, record_path, recording_url FROM call_history WHERE id = $1`,
      [id]).catch(() => ({ rows: [] }));
    if (!r.rows[0]) return { ok: false, error: 'не найдено: звонка #' + id + ' нет' };
    pathRaw = r.rows[0].record_path || r.rows[0].recording_url;
    label = 'запись разговора #' + id;
    if (!pathRaw) return { ok: false, error: 'не найдено: у звонка #' + id + ' записи нет' };
  } else if (src === 'shared_drive') {
    // ── Общая папка офиса (17.12.2026) ───────────────────────────────────
    // Доступна всем рабочим ролям (решение заказчика): Мимир читает файл
    // по относительному пути внутри \\192.168.22.10\WorkFolder.
    const driveFs = require('./shared-drive-fs');
    const roleErr = driveFs.canAccessRole(user && user.role)
      ? null
      : 'общая папка недоступна для роли ' + String((user && user.role) || 'без роли');
    if (roleErr) return { ok: false, error: roleErr };
    const p = String(a.path || a.name || '').trim();
    if (!p) {
      return { ok: false, error: 'не удалось: нужен path — путь файла в общей папке '
        + '(например «ObshayaAsgard/Тендеры/ТЗ.pdf»). Найди файл: list_shared_drive(query="часть имени")' };
    }
    const tryResolve = async (rel) => {
      const safeDrive = await driveFs.resolveSafe(rel);
      const st = await require('fs').promises.stat(safeDrive.abs);
      if (!st.isFile()) return null;
      return { ok: true, abs: safeDrive.abs, label: require('path').basename(safeDrive.abs) };
    };
    try {
      const direct = await tryResolve(p);
      if (direct) return direct;
    } catch (e) {
      // ── Путь не открылся: ищем по имени в индексе (18.12.2026) ─────────
      // Модель часто передаёт только имя файла без полного пути. Ищем в
      // shared_drive_index по имени (точное → префикс → подстрока) и
      // подставляем rel_path — тогда read_file открывает файл с первого раза.
      try {
        const base = String(p).replace(/\\/g, '/').split('/').filter(Boolean).pop() || p;
        const r = await db.query(
          `SELECT rel_path FROM shared_drive_index
            WHERE is_dir = false AND (lower(name) = lower($1)
               OR lower(name) LIKE lower($1) || '%'
               OR lower(name) LIKE '%' || lower($1) || '%')
            ORDER BY CASE WHEN lower(name) = lower($1) THEN 0
                          WHEN lower(name) LIKE lower($1) || '%' THEN 1 ELSE 2 END,
                     length(name), mtime DESC NULLS LAST
            LIMIT 1`,
          [base]
        ).catch(() => ({ rows: [] }));
        if (r.rows[0] && r.rows[0].rel_path) {
          const viaIndex = await tryResolve(r.rows[0].rel_path);
          if (viaIndex) return viaIndex;
        }
      } catch (_) { /* остаётся честный отказ ниже */ }
      return { ok: false, error: 'файл не найден в общей папке — '
        + String((e && e.message) || 'нет доступа').slice(0, 140)
        + '. Найди файл: list_shared_drive(query="часть имени")' };
    }
    return { ok: false, error: 'файл не найден в общей папке — '
      + 'путь указан неверно. Найди файл: list_shared_drive(query="часть имени")' };
  } else if (src === 'upload_path') {
    const p = String(a.path || a.name || '').trim();
    if (!p) return { ok: false, error: 'не удалось: нужен path' };
    const safe = safeUploadPath(p, { roots: ['uploads', 'agent_files'] });
    if (!safe.ok) return { ok: false, error: 'нельзя: ' + safe.error };
    // Права на файл: без этой проверки голосом и в чате читался ЛЮБОЙ файл,
    // включая чужие счета в uploads/ (дефект 07.12.2026, подтверждён верификатором).
    const acc = await assertFilePathAccess(db, user, safe.rel || p);
    if (!acc.ok) return { ok: false, error: 'нельзя: ' + (acc.error || 'нет доступа к файлу') };
    return { ok: true, abs: safe.abs, label: require('path').basename(safe.abs) };
  } else {
    return { ok: false, error: 'не удалось: неизвестный source «' + src + '». '
      + 'Можно: payment_invoice, document, doc_registry, email_attachment, call, upload_path, shared_drive' };
  }

  const safe = safeUploadPath(pathRaw, { roots: ['uploads', 'agent_files'] });
  if (!safe.ok) {
    return { ok: false, error: 'файл не найден на диске — ' + safe.error
      + '. В базе запись есть, самого документа нет' };
  }
  return { ok: true, abs: safe.abs, label };
}

/**
 * Прочитать найденный файл: текст или страницы картинками.
 *
 * Отдельно от `read_file`, потому что тот привязан к `documents` (ищет по
 * имени внутри тендера). Здесь путь уже найден и проверен.
 *
 * @param {string} abs — абсолютный путь
 * @param {string} label — имя для сообщения
 * @param {object} a — аргументы (mode, pages)
 * @returns {Promise<string>}
 */
async function readLocatedFile(abs, label, a, opts) {
  const fs = require('fs');
  const pathMod = require('path');
  const mode = String((a && a.mode) || 'text').toLowerCase();
  const ext = pathMod.extname(abs).toLowerCase();
  const name = String(label || pathMod.basename(abs));
  // Прогресс OCR (страницы) — в SSE-ленту чата (17.12.2026).
  const onProgress = (opts && typeof opts.onProgress === 'function') ? opts.onProgress : null;

  let buf;
  try { buf = await fs.promises.readFile(abs); } catch (e) {
    return 'не удалось прочитать файл: ' + String(e.message || '').slice(0, 140);
  }
  const size = buf.length;

  // ── Страницы картинками: PDF и сканы (17.12.2026) ────────────────────
  // Ветка добавлена для чтения файлов общей папки и любых других файлов
  // по source (раньше mode=pages работал только в ветке документов объекта).
  // Формат ответа — тот же {mode:'pages', pages:[{page, mime, base64}]},
  // его разбирает extractPagesForVision в роуте чата.
  if (mode === 'pages') {
    const isPdf = ext === '.pdf';
    const imageExt = !!imageMimeFor(name);
    const isImage = !isPdf && (imageExt || /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i.test(name));
    if (isImage) {
      return imageAsVisionPage(name, abs, imageExt);
    }
    if (!isPdf) {
      return 'не удалось: «' + name + '» не PDF и не картинка — mode=pages умеет PDF '
        + '(png/jpg/webp/tif), для остальных используй mode=text.';
    }
    const want = Array.isArray(a && a.pages)
      ? a.pages.map((p) => Number(p)).filter((p) => Number.isFinite(p) && p > 0)
      : [];
    let conv;
    try {
      conv = await pdfToPageFiles(abs, MAX_PAGES, PAGES_DPI);
    } catch (e) {
      return 'не удалось: PDF не сконвертирован (' + (e && e.message ? e.message : 'ошибка') + ')';
    }
    try {
      const files = conv.pages;
      if (!files.length) return fail('CONVERTER', 'не удалось: PDF пустой — pdftoppm не дал ни одной страницы');
      const picked = want.length ? files.filter((f) => want.includes(f.page)) : files;
      if (!picked.length) {
        return 'не удалось: страниц ' + want.join(', ') + ' нет в файле (всего ' + files.length + ')';
      }
      const out = [];
      for (const p of picked.slice(0, MAX_PAGES)) {
        const pageBuf = await fsp.readFile(p.file);
        out.push({ page: p.page, mime: 'image/png', base64: pageBuf.toString('base64') });
      }
      return JSON.stringify({
        mode: 'pages',
        name,
        total_pages: files.length,
        returned: out.length,
        truncated: files.length > out.length,
        pages: out
      });
    } finally {
      await fsp.rm(conv.tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // ── XLSX: значения с адресами ячеек (27.12.2026) ────────────────────
  // Плоский текст Excel не давал модели увидеть A1/B2 — правка cells/range
  // была невозможна. mode=xlsx (или адреса по умолчанию для .xlsx) отдаёт
  // адреса, формулы `=…`, даты dd.mm.yyyy.
  if (ext === '.xlsx' || ext === '.xlsm' || ext === '.xls') {
    const office = require('./office-edit');
    const xl = await office.readXlsx(abs, {
      sheet: a && a.sheet, range: a && a.range, limit: (a && a.limit) || 200
    });
    if (!xl.ok) return 'не удалось: ' + xl.error;
    return JSON.stringify({
      mode: 'xlsx',
      name,
      sheet: xl.sheet,
      sheets: xl.sheets,
      rows_total: xl.rows_total,
      truncated: xl.truncated,
      cells: xl.cells.slice(0, 200),
      text: xl.text.slice(0, MAX_LIST_OUT)
    });
  }

  // ── Текст ────────────────────────────────────────────────────────────
  {
    const offset = Math.max(0, Number(a && a.offset) || 0);
    // D-580 (WP2-2.7): clamp limit до MAX_DOC_OUT (см. комментарий у readLocatedFile).
    const limit = Math.min(MAX_DOC_OUT, Number(a && a.limit) > 0 ? Number(a.limit) : MAX_DOC_OUT);
    // Пагинация вместо молчаливой обрезки на 20 000 символов (15.12.2026):
    // модель может дочитать файл по offset, а не остаётся с обрывком.
    const paged = (text, label) => {
      const page = sliceWithCursor(text, offset, limit);
      let out = 'Файл «' + label + '» — текст: всего ' + page.total + ' символов, '
        + 'показано ' + page.body.length + ' с позиции ' + offset + '.\n' + page.body;
      if (page.next == null) out += '\n[файл прочитан полностью]';
      else out += '\n…[не конец: продолжение — read_file(source=..., offset=' + page.next + ')]';
      return out;
    };
    if (['.txt', '.csv', '.md', '.json', '.log', '.xml', '.html'].includes(ext)) {
      const text = buf.toString('utf8');
      return paged(text, name + ' (' + Math.max(1, Math.round(size / 1024)) + ' КБ)');
    }
    // PDF/DOCX/XLSX: извлечение текста уже есть в проекте и проверено на
    // счетах — `extractInvoiceFileText(путь, имя)`. Принимает путь, а не
    // буфер, поэтому передаём файл как есть.
    try {
      const extract = require('./invoice-doc-text');
      if (typeof extract.extractInvoiceFileText === 'function' || typeof extract.extractTextCached === 'function') {
        // ── Кэш по файлу (17.12.2026) ──────────────────────────────────
        // Скан на 15 страниц — ~110 с OCR. Без кэша повторный вызов
        // (find_in_document, второе read_file) гонял vision-OCR заново.
        const r = typeof extract.extractTextCached === 'function'
          ? await extract.extractTextCached(abs, name, onProgress)
          : await extract.extractInvoiceFileText(abs, name, onProgress);
        const text = r && (typeof r.text === 'string' ? r.text : (r.ok ? r.text : ''));
        if (text && String(text).trim()) {
          // Помечаем источник текста: vision-OCR / image_ocr — значит скана
          // без слоя, и модель не должна говорить «текстовый слой был».
          // 17.12.2026: после OCR скана Мимир ответил «текстовый слой есть».
          const eng = String((r && r.engine) || '');
          const viaOcr = /ocr/i.test(eng);
          const pagedOut = paged(String(text), name);
          return viaOcr
            ? pagedOut + '\n[текст получен через OCR скана (' + eng + '): текстового слоя в файле НЕ БЫЛО]'
            : pagedOut;
        }
      }
    } catch (_) { /* извлечение недоступно — честно скажем */ }
  }

  return 'Файл «' + name + '» найден (' + Math.max(1, Math.round(size / 1024)) + ' КБ, '
    + (ext || 'без расширения') + '), но текст не извлечён. '
    + 'Чтобы посмотреть содержимое — read_file(source=..., mode=pages) для PDF/сканов, '
    + 'или send_file, чтобы отдать файл РП.';
}

/**
 * JSON-ответ «файл отдан» — тот же контракт, что у `write_agent_file`.
 *
 * ── Почему контракт именно такой ────────────────────────────────────────
 * `extractArtifacts` (mimir-artifacts.js) собирает карточку файла из полей
 * `ok`/`file`/`path`/`size`/`url`/`mime`. Если вернуть свой формат, файл
 * уйдёт в текст и в чате не появится — ровно та ошибка, из-за которой
 * `save_to_card` «сохранял» без файла. Поэтому один контракт на всех.
 *
 * `url` ведёт на существующий роут `/api/mimir-chat/agent-file`, но он
 * ограничен папкой `agent_files`. Для файлов из `uploads/` отдаём
 * `download_url` на прямой путь — фронт умеет и то, и другое; а `path`
 * хранится для повторной выдачи.
 *
 * @param {string} abs — абсолютный путь
 * @param {string} rel — путь как его видит человек (`/uploads/...`)
 * @param {string} label — имя для карточки
 * @returns {string} JSON
 */
function filePayload(abs, rel, label, opts) {
  const fs = require('fs');
  const pathMod = require('path');
  const o = opts || {};
  const name = String(label || pathMod.basename(abs)).slice(0, 200);
  const ext = pathMod.extname(abs).toLowerCase();
  let size = 0;
  try { size = fs.statSync(abs).size; } catch (_) { size = 0; }

  const MIME = {
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.xls': 'application/vnd.ms-excel',
    '.doc': 'application/msword',
    '.csv': 'text/csv; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.zip': 'application/zip',
    '.rar': 'application/vnd.rar',
    '.7z': 'application/x-7z-compressed',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg'
  };
  const mime = MIME[ext] || 'application/octet-stream';

  // Скачивание существующего файла: путь в query, чтобы не заводить роут
  // на каждый корень. Роут `file` ниже проверяет containment сам.
  // Для файлов общей папки адрес свой (/api/shared-drive/download) — его
  // передаёт вызывающий через opts.url.
  const url = String(o.url || '').trim()
    || ('/api/mimir-chat/file?path=' + encodeURIComponent(rel));

  return JSON.stringify({
    ok: true,
    file: name,
    path: rel,
    size,
    ext,
    mime,
    kind: 'existing_file',
    url,
    download_url: url,
    message: 'Файл: ' + name + ' (' + Math.max(1, Math.round(size / 1024)) + ' КБ)'
  });
}

/**
 * Безопасный путь к файлу внутри разрешённых корней.
 *
 * ── Зачем своя функция, а не `agent-files.safePath` ──────────────────────
 * `safePath` держит Мимира в `agent_files/{uid}`. Это правильно для записи,
 * но для ЧТЕНИЯ не годится: РП просит «пришли счёт», а скан лежит в
 * `uploads/payment-invoices/`. Задача 05.12.2026 — отдавать любые файлы,
 * включая не созданные Мимиром.
 *
 * ── Что защищает ─────────────────────────────────────────────────────────
 *   • выход за пределы корня (`..`, абсолютный путь) — `path.resolve` +
 *     проверка префикса, а не сравнение строк;
 *   • подделка через префикс (`uploadsBAD` не начинается с `uploads/` +
 *     разделитель) — проверяем со `path.sep`;
 *   • симлинк наружу — `realpath` после существования.
 *
 * Возвращает абсолютный путь либо `{ok:false}` с причиной. Не «молча null»:
 * причина нужна, чтобы модель сказала РП, что именно не так.
 *
 * @param {string} rel — путь, как его видит человек (`/uploads/...` или `uploads/...`)
 * @param {{roots?:string[]}} [opts]
 * @returns {{ok:true, abs:string, rel:string}|{ok:false, error:string}}
 */
/**
 * Права на конкретный ФАЙЛ в uploads/ или agent_files/ (дефект 07.12.2026).
 *
 * Зачем: `GET /api/mimir-chat/file`, `read_file(source:'upload_path')` и
 * `send_file` проверяли только авторизацию и containment внутри корня.
 * Любой вошедший пользователь, зная путь, скачивал ЛЮБОЙ файл: верификатор
 * под ролью PM получил чужой счёт контрагента на 312 КБ и файл из чужой
 * папки `agent_files/{чужой id}/`. Контур прав на данные работал
 * (`list_documents` → NO_ACCESS), а файловый канал его обходил.
 *
 * Правила:
 *   `agent_files/{ownerId}/...` — только владелец или роль, видящая всё;
 *   `uploads/...`              — только роль, видящая всё: эти файлы
 *                                принадлежат объектам (тендер, счёт, письмо),
 *                                владельца по пути определить нельзя.
 *
 * @returns {Promise<{ok:boolean, notFound?:boolean, error?:string}>}
 */
async function assertFilePathAccess(db, user, relPath) {
  const raw = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!user || !user.id) return { ok: false, notFound: true, error: 'нет пользователя' };

  // ── Нормализация ДО разбора (дефект 07.12.2026) ────────────────────────
  // Без этого путь `/agent_files/3463/../../agent_files/3474/x` формально
  // начинается с папки 3463, и проверка владельца пропускала его, хотя
  // файл физически лежит у 3474. normalize схлопывает `..` строкой, без
  // обращения к диску: `path.normalize` здесь не нужен и опасен на Windows.
  const parts = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { parts.pop(); continue; }
    parts.push(seg);
  }
  const a = parts.join('/');

  // Если после схлопывания осталось `..` — путь выходит за корень.
  if (a.split('/').includes('..')) return { ok: false, error: 'нет доступа к файлу' };

  // Роли, видящие всё, файлы не ограничивают — как и в assertObjectAccess.
  if (String(user.role || '') === 'ADMIN' || seesAllObjects(user)) {
    return { ok: true };
  }

  const m = a.match(/(?:^|\/)agent_files\/(\d+)(?:\/|$)/);
  if (m) {
    const ownerId = Number(m[1]);
    if (!Number.isFinite(ownerId)) return { ok: false, notFound: true, error: 'нет доступа к файлу' };
    return ownerId === Number(user.id)
      ? { ok: true }
      : { ok: false, error: 'нет доступа к файлу' };
  }

  // uploads/: без объектной привязки доступ только «видящим всё».
  return { ok: false, error: 'нет доступа к файлу' };
}

function safeUploadPath(rel, opts) {
  const o = opts || {};
  const raw = String(rel == null ? '' : rel).replace(/\\/g, '/').trim();
  if (!raw) return { ok: false, error: 'пустой путь' };

  // Абсолютные URL и file:// не принимаем: только путь внутри проекта.
  if (/^[a-z]+:\/\//i.test(raw) || raw.startsWith('//')) {
    return { ok: false, error: 'внешние ссылки не принимаются — нужен путь внутри uploads/ или agent_files/' };
  }

  const fs = require('fs');
  const pathMod = require('path');
  const roots = (Array.isArray(o.roots) && o.roots.length)
    ? o.roots
    : ['uploads', 'agent_files'];

  for (const root of roots) {
    const rootAbs = pathMod.resolve(process.cwd(), root);
    // Путь может прийти с ведущим слэшем (`/uploads/x`) — снимаем и
    // приклеиваем к корню, иначе resolve уведёт в системный `/uploads`.
    //
    // ── Граница имени корня (дефект 05.12.2026) ──────────────────────────
    // Сначала стояло `tail.startsWith(root)` без разделителя, и `uploadsBAD/x`
    // превращалось в `uploads/BAD/x`: проверка «не наш корень» пропускала
    // чужой сегмент, а разрешённый путь получался из подставленного имени.
    // Теперь корень совпадает только целиком: `uploads/`, `uploads` в конце
    // строки или после слэша.
    let tail = raw;
    const withSlash = root + '/';
    if (tail.startsWith('/' + withSlash)) tail = tail.slice(root.length + 2);
    else if (tail.startsWith(withSlash)) tail = tail.slice(root.length + 1);
    else if (tail === '/' + root || tail === root) tail = '';
    else continue;                          // не наш корень — пробуем следующий

    const abs = pathMod.resolve(rootAbs, tail.replace(/^\/+/, ''));
    // containment сравниваем с разделителем: `uploadsBAD` не должен пройти.
    if (abs !== rootAbs && !abs.startsWith(rootAbs + pathMod.sep)) {
      return { ok: false, error: 'путь выходит за пределы ' + root + '/' };
    }
    if (!fs.existsSync(abs)) {
      return { ok: false, error: 'файла нет на диске: ' + abs.replace(process.cwd(), '').replace(/\\/g, '/') };
    }
    let stat;
    try { stat = fs.statSync(abs); } catch (e) {
      return { ok: false, error: 'файл не читается: ' + String(e.message || '').slice(0, 120) };
    }
    if (!stat.isFile()) return { ok: false, error: 'это папка, а не файл' };

    // Симлинк наружу: сверяем реальный путь с реальным корнем.
    try {
      const realAbs = fs.realpathSync(abs);
      const realRoot = fs.realpathSync(rootAbs);
      if (realAbs !== realRoot && !realAbs.startsWith(realRoot + pathMod.sep)) {
        return { ok: false, error: 'симлинк ведёт за пределы ' + root + '/' };
      }
      return { ok: true, abs: realAbs, rel: '/' + root + '/' + tail.replace(/^\/+/, '') };
    } catch (_) {
      return { ok: false, error: 'путь не разрешён' };
    }
  }

  return { ok: false, error: 'путь должен начинаться с uploads/ или agent_files/' };
}

/**
 * Можно ли этому пользователю писать в сессию просчёта.
 *
 * ── Зачем отдельная проверка (F-3, 18.11.2026) ─────────────────────────
 * `run_analysis`, `patch_position` и `run_calc` меняют состояние сессии по
 * `session_uid`, который приходит от МОДЕЛИ. Роут `/message` проверяет
 * права на объект ЧАТА, но не на сессию: PM мог открыть свой чат по своему
 * тендеру, попросить «поправь позицию p1 в сессии X» — и правка ушла бы в
 * чужой просчёт, потому что id сессии модель может назвать любой.
 *
 * Правила — те же, что `canSeeSession` в `tkp_quick.js` (D-389):
 *   • ADMIN — всегда;
 *   • автор сессии — всегда;
 *   • сессия по объекту — если объект доступен (РП тендера / ответственный
 *     по работе / руководство и бухгалтерия);
 *   • личный черновик без объекта — только автор (чужие наброски ТЗ не читаем).
 *
 * @returns {{ok:true, session:object}|{ok:false, code:number, error:string}}
 */
async function assertSessionWrite(db, user, sessionUid) {
  const uid = String(sessionUid || '').trim();
  if (!uid) return { ok: false, code: 400, error: 'не указан session_uid' };

  let sess;
  try {
    const r = await db.query(
      `SELECT session_uid, author_id, tender_id, parent_work_id, pre_tender_id, status
         FROM tkp_quick_sessions WHERE session_uid = $1 LIMIT 1`,
      [uid]
    );
    sess = r.rows[0];
  } catch (e) {
    return { ok: false, code: 500, error: 'сессия не прочитана: ' + (e && e.message ? e.message : 'ошибка БД') };
  }
  if (!sess) return { ok: false, code: 404, error: 'сессия ' + uid + ' отсутствует' };

  const userId = Number(user && user.id) || 0;
  const role = String((user && user.role) || '').toUpperCase();
  if (role === 'ADMIN') return { ok: true, session: sess };
  if (Number(sess.author_id) === userId) return { ok: true, session: sess };

  const workId = Number(sess.parent_work_id) || 0;
  const tenderId = Number(sess.tender_id) || 0;
  // Чужой черновик без объекта — личные наброски: не отдаём и не правим.
  // ЭТА проверка стоит ПЕРЕД списками полного доступа: даже ТО не должен
  // читать или править личные наброски коллеги, у которых нет объекта.
  if (!workId && !tenderId) {
    return { ok: false, code: 403, error: 'это личный черновик другого пользователя' };
  }

  // Руководство и бухгалтерия — по объекту видели и раньше. ТО/HEAD_TO
  // добавлены (a6-roles): они ведут просчёты по всем тендерам, поэтому
  // черновик в рамках доступного объекта им открыт. `DIRECTOR` и
  // `OFFICE_MANAGER` оставлены как были — сужать права этой правкой нельзя.
  const FULL = ['BUH', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV',
    'DIRECTOR', 'OFFICE_MANAGER', 'HEAD_PM'];
  if (FULL.includes(role) || seesAllObjects(user)) return { ok: true, session: sess };

  try {
    if (workId) {
      const own = await db.query(
        `SELECT 1 FROM works w WHERE w.id = $1 AND (w.pm_id = $2 OR w.manager_id = $2) LIMIT 1`,
        [workId, userId]
      );
      if (own.rows.length) return { ok: true, session: sess };
    }
    if (tenderId) {
      // Доступ к тендеру: расчётчик, автор или участник согласования.
      // Проверка EXISTS, а не JOIN с LIMIT 1 — у тендера бывает несколько
      // просчётов (пересдачи), и «первый попавшийся» дал бы ложный 403.
      const own = await db.query(
        `SELECT 1 FROM tenders t
           LEFT JOIN tender_rp_reviews rev ON rev.tender_id = t.id
          WHERE t.id = $1 AND t.deleted_at IS NULL
            AND (t.calculator_user_id = $2 OR t.created_by = $2
                 OR rev.calculator_user_id = $2
                 OR EXISTS (SELECT 1 FROM tender_rp_review_collaborators c
                             WHERE c.review_id = rev.id AND c.pm_user_id = $2
                               AND c.revoked_at IS NULL))
          LIMIT 1`,
        [tenderId, userId]
      );
      if (own.rows.length) return { ok: true, session: sess };
    }
  } catch (e) {
    // Ошибка проверки — закрываем доступ, а не открываем.
    return { ok: false, code: 500, error: 'не удалось проверить доступ: ' + (e && e.message ? e.message : 'ошибка БД') };
  }

  return { ok: false, code: 403, error: 'сессия относится к чужому объекту' };
}

/**
 * Можно ли этому пользователю трогать ОБЪЕКТ из аргументов инструмента.
 *
 * ── Зачем проверка именно здесь (F-4, 18.11.2026) ──────────────────────
 * Роуты `/message`, `/history`, `/search` закрыты `assertTenderAccess` и
 * проверяют права на объект ЧАТА. Но инструменты получают `tender_id`,
 * `pre_tender_id`, `session_uid` и `work_id` ОТ МОДЕЛИ — а модель подставляет
 * то, что назвал РП в тексте. Прямой вызов `executeTool` (и любой чат, где
 * модель назвала чужой id) прав не проверял: PM 3462, не дежурный и не
 * владелец, получил `list_documents(2170)` — «найдено 6 документов» — и текст
 * чужого файла через `read_file`. То же с `get_analysis` / `get_smeta` /
 * `run_calc` по чужой сессии и с семью инструментами по `work_id`.
 *
 * ── Почему правила скопированы, а не «придуманы» ───────────────────────
 * Это те же правила, что в `assertTenderAccess` (роуты), в
 * `assertSessionWrite` (запись в сессию) и в `src/routes/works.js` (работы).
 * Разъехавшиеся правила дают худший дефект, чем их отсутствие: РП видит
 * объект в списке чатов, а инструмент отвечает «нет доступа». Поэтому доступ
 * к тендеру считается ровно как в роуте — включая участников согласования
 * (`collaborators`), иначе коллега по общему разбору получил бы ложный отказ.
 * Доступ к сессии считается ровно как в `assertSessionWrite`, чтобы чтение не
 * оказалось СТРОЖЕ записи: если РП вправе править сессию, читать её он тоже
 * вправе.
 *
 * ── Проверяются ВСЕ переданные id, а не первый ─────────────────────────
 * Ранний выход на первом успешном ключе открыл бы обход: «свой tender_id +
 * чужой work_id» прошёл бы по тендеру и не проверил работу. Поэтому каждый
 * непустой идентификатор обязан пройти свою проверку.
 *
 * @param {object} db — пул PostgreSQL
 * @param {{id:number, role:string}} user
 * @param {object} [args] — аргументы инструмента (недоверенный JSON от модели)
 * @returns {Promise<{ok:true}|{ok:false, notFound?:boolean, error:string}>}
 */
/**
 * Доступ к тендеру — вынесено из `assertObjectAccess`, чтобы тем же правилом
 * проверять ТКП по `tkp_id` (`open_tkp` / `edit_tkp` / `send_tkp`).
 *
 * Причина выноса: `tkp_id` тоже приходит от модели. Без проверки РП мог бы
 * открыть или — хуже — ОТПРАВИТЬ ЗАКАЗЧИКУ чужое ТКП, подставив id в текст.
 * Прямая проверка «tkp.author_id == я» не годится: на проде ТКП готовит один
 * сотрудник, а отправляет дежурный/ТО, и правило разошлось бы с роутами.
 * Проверяем по объекту — тендеру, к которому ТКП привязано.
 *
 * @param {object} db
 * @param {object} user
 * @param {number} tenderId
 * @returns {Promise<{ok:true}|{ok:false, notFound?:boolean, error:string}>}
 */
async function assertTenderAccessFor(db, user, tenderId) {
  const role = String((user && user.role) || '').toUpperCase();
  // Полный доступ по роли (a6-roles, 18.11.2026): ТО и руководство ведут все
  // просчёты, поэтому проверка владения/дежурства для них бессмысленна.
  if (seesAllObjects(user)) return { ok: true };
  const userId = Number(user && user.id) || 0;
  if (!userId) return { ok: false, error: 'не удалось определить пользователя' };

  const t = (await db.query(
    `SELECT id, calculator_user_id, created_by
       FROM tenders
      WHERE id = $1 AND deleted_at IS NULL
      LIMIT 1`,
    [tenderId]
  )).rows[0];
  // notFound отделяет «объекта нет» от «нет прав»: модель иначе примет
  // чужой тендер за удалённый и придумает данные вместо честного отказа.
  if (!t) return { ok: false, notFound: true, error: 'тендер #' + tenderId + ' не найден' };

  // Своё — это расчётчик, автор или участник согласования. Проверяем все
  // три, а не выходим на первом: «не своё» здесь ещё не приговор, ниже
  // будет дежурство.
  let own = Number(t.calculator_user_id) === userId || Number(t.created_by) === userId;
  if (!own) {
    // Просчётов у тендера бывает несколько (пересдачи). EXISTS, а не строка
    // из JOIN: `LIMIT 1` по соединению мог взять «чужой» просчёт и выдать
    // ложный отказ своему РП.
    const rev = (await db.query(
      `SELECT 1 FROM tender_rp_reviews
        WHERE tender_id = $1 AND calculator_user_id = $2
        LIMIT 1`,
      [tenderId, userId]
    )).rows[0];
    own = !!rev;
  }
  if (!own) {
    // Участник согласования видит общий разбор — это тоже свой тендер.
    const collab = (await db.query(
      `SELECT 1 FROM tender_rp_review_collaborators c
         JOIN tender_rp_reviews r ON r.id = c.review_id
        WHERE r.tender_id = $1 AND c.pm_user_id = $2
          AND c.revoked_at IS NULL
        LIMIT 1`,
      [tenderId, userId]
    )).rows[0];
    own = !!collab;
  }
  if (!own) {
    // Дежурство — последним: это лишний запрос, а «своему» тендеру он не нужен.
    try {
      const helpers = require('./tender-registry-helpers');
      const duty = await helpers.getCurrentDuty(db);
      own = !!(duty && Number(duty.pm_user_id) === userId);
    } catch (_) {
      /* нет ростера — значит и дежурства нет; решает проверка выше */
    }
  }
  if (!own) return { ok: false, error: 'нет доступа к тендеру #' + tenderId };
  return { ok: true };
}

async function assertObjectAccess(db, user, args) {
  const a = args || {};
  const role = String((user && user.role) || '').toUpperCase();
  // ── Полный доступ по роли (a6-roles, 18.11.2026) ────────────────────────
  // Здесь НЕ ранний выход для всех ролей SEE_ALL: внутри этой же функции
  // проверяется сессия (`assertSessionWrite`), а она обязана отсекать ЧУЖИЕ
  // личные черновики без объекта даже для ТО. Ранний `return ok` открыл бы
  // ровно эту дыру. Поэтому полный доступ применяется в каждой объектной
  // ветке ниже: тендер и ТКП — через `assertTenderAccessFor`, работа — по
  // правилу works.js (ограничение только для PM), заявка — здесь, сессия —
  // в `assertSessionWrite` (после отсечения черновиков без объекта).
  // ADMIN остаётся безусловным: это было и до правки.
  if (role === 'ADMIN') return { ok: true };
  const seeAll = seesAllObjects(user);

  const userId = Number(user && user.id) || 0;
  // Без id пользователя проверять нечего — закрываем, а не открываем.
  if (!userId) return { ok: false, error: 'не удалось определить пользователя' };

  // ── Тендер ──────────────────────────────────────────────────────────────
  const tenderId = Number(a.tender_id) || 0;
  if (tenderId) {
    const acc = await assertTenderAccessFor(db, user, tenderId);
    if (!acc.ok) return acc;
  }

  // ── ТКП ─────────────────────────────────────────────────────────────────
  // Колонки читаем по факту схемы: в старых контурах у tkp нет `updated_at`
  // и `deleted_at`, и жёсткий SELECT завалил бы проверку доступа — то есть
  // закрыл бы инструмент вообще.
  const tkpId = Number(a.tkp_id) || 0;
  if (tkpId) {
    const have = await tableColumns(db, 'tkp').catch(() => new Set());
    if (!have.size) return { ok: false, notFound: true, error: 'ТКП #' + tkpId + ' не найден' };
    const sel = ['id', have.has('tender_id') ? 'tender_id' : 'NULL::integer AS tender_id',
      have.has('author_id') ? 'author_id' : 'NULL::integer AS author_id'].join(', ');
    const row = (await db.query(
      `SELECT ${sel} FROM tkp WHERE id = $1 LIMIT 1`,
      [tkpId]
    )).rows[0];
    if (!row) return { ok: false, notFound: true, error: 'ТКП #' + tkpId + ' не найден' };

    if (row.tender_id) {
      // Привязанное ТКП живёт по правилам тендера: кто видит тендер — видит ТКП.
      const acc = await assertTenderAccessFor(db, user, Number(row.tender_id));
      if (!acc.ok) {
        return { ok: false, notFound: acc.notFound, error: acc.error };
      }
    } else if (Number(row.author_id) !== userId) {
      // ТКП без тендера (standalone) — личный документ автора. Отправлять его
      // заказчику от чужого имени никто, кроме автора, не вправе.
      return { ok: false, error: 'нет доступа к ТКП #' + tkpId };
    }
  }

  // ── Заявка ──────────────────────────────────────────────────────────────
  // Владельца берём из личного канбана: в `pre_tender_requests` его нет.
  // Владелец карточки — РП, но по плану (a6-roles) ТО видит ВСЕ заявки:
  // карточка в канбане это способ закрепления, а не секрет от ТО. Личным
  // остаётся только черновик без объекта (`assertSessionWrite`), а не заявка.
  const preId = Number(a.pre_tender_id) || 0;
  if (preId) {
    const k = (await db.query(
      `SELECT owner_user_id FROM personal_kanban_cards
        WHERE entity_kind = 'pre_tender' AND entity_id = $1
        ORDER BY id DESC LIMIT 1`,
      [preId]
    )).rows[0];
    if (!k) return { ok: false, notFound: true, error: 'заявка #' + preId + ' не найдена' };
    if (!seeAll && Number(k.owner_user_id) !== userId) {
      return { ok: false, error: 'нет доступа к заявке #' + preId };
    }
  }

  // ── Сессия просчёта ─────────────────────────────────────────────────────
  // `session_uid` тоже приходит от модели, поэтому проверка та же, что перед
  // записью в сессию: автор, либо сессия по доступному объекту. Собственная
  // упрощённая проверка здесь разошлась бы с записью.
  const sessUid = String(a.session_uid || '').trim();
  if (sessUid) {
    const acc = await assertSessionWrite(db, user, sessUid);
    if (!acc.ok) {
      return {
        ok: false,
        // 404 у assertSessionWrite — сессии нет; 403 — есть, но чужая.
        notFound: acc.code === 404,
        error: acc.error || 'нет доступа к сессии',
      };
    }
  }

  // ── Работа ──────────────────────────────────────────────────────────────
  // Семь читающих инструментов берут `work_id` (счета, акты, бригада, табель,
  // ФОТ, переписка, заработок) — это тот же класс дыры, что тендер и сессия:
  // id приходит от модели. Правило берём из `src/routes/works.js`, чтобы чат
  // не оказался строже интерфейса: PM видит только свои работы (и работу без
  // `pm_id` — она ещё не закреплена), остальные роли — все.
  const workId = Number(a.work_id) || 0;
  if (workId) {
    const w = (await db.query(
      `SELECT id, pm_id FROM works WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
      [workId]
    )).rows[0];
    if (!w) return { ok: false, notFound: true, error: 'работа #' + workId + ' не найдена' };
    if (role === 'PM' && w.pm_id && Number(w.pm_id) !== userId) {
      return { ok: false, error: 'нет доступа к работе #' + workId };
    }
  }

  // Ни одного идентификатора объекта в аргументах — личный чат, проверять
  // нечего. Все ПЕРЕДАННЫЕ идентификаторы выше обязаны были пройти: ранний
  // выход на первом успешном ключе открыл бы обход через «свой tender_id +
  // чужой work_id».
  return { ok: true };
}

/**
 * Колонки таблицы по факту, а не по ожиданию.
 *
 * Схема на разных контурах расходится: V468 добавила stage/stage_state,
 * V252 — редакции писем. Запрос «по документации» падает на непрокаченной
 * базе, и Мимир вместо данных получает «column does not exist». Поэтому
 * состав колонок читаем из information_schema и собираем SELECT из того,
 * что реально есть.
 *
 * @param {object} db
 * @param {string} table
 * @returns {Promise<Set<string>>}
 */
async function tableColumns(db, table) {
  const r = await db.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`,
    [table]
  );
  return new Set(r.rows.map((x) => x.column_name));
}

// ═══════════════════════════════════════════════════════════════════════════
// ФАЙЛЫ ДОКУМЕНТОВ
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Запустить бинарь и дождаться выхода — без shell, аргументы массивом.
 * Отсутствие бинаря на диске отдаём как ENOENT: по этому коду вызывающий
 * отличает «конвертера нет» от «файл битый» (см. imageAsVisionPage).
 */
function execFileP(cmd, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args);
    let stderr = '';
    proc.stderr.on('data', (buf) => { stderr += buf.toString(); });
    proc.on('error', (err) => {
      if (err && (err.code === 'ENOENT' || /ENOENT/i.test(String(err.message)))) {
        const miss = new Error(cmd + ': конвертер не найден на сервере');
        miss.code = 'ENOENT';
        reject(miss);
        return;
      }
      reject(err);
    });
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(cmd + ' завершился с кодом ' + code + ': ' + stderr.slice(0, 300)));
    });
  });
}

/**
 * Метаданные документов для списка: размер и роль лежат в разных таблицах
 * в зависимости от того, тендер это или заявка из почты.
 * @returns {Promise<Map<string, {size:number, role:string}>>}
 */
async function docMetaMap(db, ref) {
  const map = new Map();
  const put = (name, size, role) => {
    const key = String(name || '').toLowerCase();
    if (!key) return;
    map.set(key, { size: Number(size) || 0, role: String(role || '') });
  };
  try {
    if (ref.tender_id) {
      const r = await db.query(
        `SELECT original_name, size, type, category FROM documents WHERE tender_id = $1 ORDER BY id`,
        [ref.tender_id]
      );
      for (const x of r.rows) put(x.original_name, x.size, firstOf(x.type, x.category));
    }
    if (ref.pre_tender_id) {
      const pt = (await db.query(
        `SELECT email_id, manual_documents FROM pre_tender_requests WHERE id = $1`,
        [ref.pre_tender_id]
      )).rows[0] || {};
      if (pt.email_id) {
        const r = await db.query(
          `SELECT COALESCE(original_filename, filename) AS name, size, mime_type
             FROM email_attachments WHERE email_id = $1 ORDER BY id`,
          [pt.email_id]
        );
        for (const x of r.rows) put(x.name, x.size, x.mime_type);
      }
      const manual = Array.isArray(pt.manual_documents) ? pt.manual_documents : [];
      for (const m of manual) put(firstOf(m.original_name, m.filename), m.size, m.mime_type);
    }
  } catch (_) { /* метаданные необязательны — список соберём без размеров */ }
  return map;
}

/**
 * Найти документ на диске по имени.
 * Порядок тот же, что у OCR: documents → email_attachments → ручные файлы
 * заявки. Иначе Мимир «не видит» файл, который РП приложил руками.
 * @returns {Promise<{ok:true, abs:string, mime:string}|{ok:false, error:string}>}
 */
async function resolveDocFile(db, ref, name) {
  const want = String(name || '').trim();
  if (!want) return { ok: false, error: 'не указано имя файла' };
  const pdfOcr = require('./pdf-ocr'); // тяжёлый модуль (поиск бинарей) — только по нужде

  if (ref.tender_id) {
    let r = await db.query(
      `SELECT filename, original_name, download_url, file_url, mime_type
         FROM documents
        WHERE tender_id = $1 AND (original_name = $2 OR filename = $2)
        ORDER BY id LIMIT 1`,
      [ref.tender_id, want]
    );
    // Короткое имя файла («7. Форма…») без полного хвоста — matchDocumentName
    // (правило 2д: «Приложение № N к ТЗ» сюда не резолвится).
    if (!r.rows[0]) {
      const all = await db.query(
        `SELECT filename, original_name, download_url, file_url, mime_type
           FROM documents WHERE tender_id = $1 ORDER BY id`,
        [ref.tender_id]
      ).catch(() => ({ rows: [] }));
      const hit = mimirChat.matchDocumentName(
        want,
        all.rows.map((x) => x.original_name || x.filename)
      );
      if (hit) {
        r = {
          rows: all.rows.filter(
            (x) => x.original_name === hit || x.filename === hit
          )
        };
      }
    }
    const row = r.rows[0];
    if (row) {
      const abs = pdfOcr.resolveDocumentPath(row);
      if (abs) return { ok: true, abs, mime: String(row.mime_type || '') };
      return { ok: false, error: 'файл «' + want + '» числится в карточке, но на диске его нет' };
    }
  }

  if (ref.pre_tender_id) {
    const pt = (await db.query(
      `SELECT email_id, manual_documents FROM pre_tender_requests WHERE id = $1`,
      [ref.pre_tender_id]
    )).rows[0] || {};

    if (pt.email_id) {
      const r = await db.query(
        `SELECT file_path, filename, original_filename, mime_type
           FROM email_attachments
          WHERE email_id = $1 AND (filename = $2 OR original_filename = $2)
          LIMIT 1`,
        [pt.email_id, want]
      );
      const row = r.rows[0];
      if (row) {
        // file_path хранится относительно uploads — резолвер понимает оба вида.
        const abs = pdfOcr.resolveDocumentPath({
          filename: row.file_path || row.filename,
          file_url: row.file_path
        });
        if (abs) return { ok: true, abs, mime: String(row.mime_type || '') };
      }
    }

    const manual = Array.isArray(pt.manual_documents) ? pt.manual_documents : [];
    const hit = manual.find(
      (m) => firstOf(m.original_name, m.filename).toLowerCase() === want.toLowerCase()
    );
    if (hit) {
      const rel = String(hit.path || '').trim();
      const abs = rel
        ? (path.isAbsolute(rel) ? rel : path.join(__dirname, '..', '..', rel))
        : '';
      if (abs && fs.existsSync(abs)) return { ok: true, abs, mime: String(hit.mime_type || '') };
      return { ok: false, error: 'файл «' + want + '» есть в карточке, но на диске не найден' };
    }
  }

  return { ok: false, error: 'документ «' + want + '» не найден. Список — через list_documents' };
}

/**
 * Текст ручного документа заявки (manual_documents) — их нет ни в documents,
 * ни в email_attachments, а РП считает их обычными файлами.
 * @returns {Promise<{ok:boolean, text?:string, error?:string}|null>}
 */
async function manualDocText(db, ref, name) {
  if (!ref.pre_tender_id) return null;
  const pt = (await db.query(
    `SELECT manual_documents FROM pre_tender_requests WHERE id = $1`,
    [ref.pre_tender_id]
  )).rows[0];
  const list = pt && Array.isArray(pt.manual_documents) ? pt.manual_documents : [];
  const want = String(name || '').toLowerCase();
  const hit = list.find((m) => firstOf(m.original_name, m.filename).toLowerCase() === want);
  if (!hit) return null;

  const resolved = await resolveDocFile(db, ref, name);
  if (!resolved.ok) return { ok: false, error: resolved.error };

  const ext = path.extname(resolved.abs).toLowerCase();
  try {
    if (ext === '.txt' || ext === '.csv' || ext === '.md') {
      return { ok: true, text: await fsp.readFile(resolved.abs, 'utf8') };
    }
    const extractor = require('./attachment-text');
    const res = await extractor.extractFile(resolved.abs, firstOf(hit.original_name, hit.filename), hit.mime_type);
    if (res && res.ok) return { ok: true, text: String(res.text || '') };
    return { ok: false, error: 'текст не извлечён: ' + firstOf(res && res.error, 'неизвестная причина') };
  } catch (e) {
    return { ok: false, error: 'текст не извлечён: ' + e.message };
  }
}

/**
 * PDF → PNG-страницы во временной папке.
 * Повторяет `_pdfToPages` из pdf-ocr (она приватная), но каталог обязан
 * удалиться даже при ошибке — иначе /tmp на проде забивается насовсем.
 *
 * Возвращает tmpDir отдельно от страниц: если pdftoppm не дал ни одной
 * страницы, путь к каталогу иначе теряется и мусор остаётся навсегда.
 *
 * @param {string} pdfPath
 * @param {number} maxPages
 * @param {number} dpi
 * @returns {Promise<{tmpDir:string, pages:Array<{page:number, file:string}>}>}
 */
async function pdfToPageFiles(pdfPath, maxPages, dpi) {
  const pdfOcr = require('./pdf-ocr');
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mimir-tool-'));
  try {
    const outPrefix = path.join(tmpDir, 'page');
    await execFileP(pdfOcr.PDFTOPPM_BIN, [
      '-png', '-r', String(dpi), '-f', '1', '-l', String(maxPages), pdfPath, outPrefix
    ]);
    const files = (await fsp.readdir(tmpDir))
      .filter((f) => f.startsWith('page-') && f.toLowerCase().endsWith('.png'))
      .sort((a, b) => {
        const na = parseInt((a.match(/-(\d+)\.png$/i) || [])[1] || '0', 10);
        const nb = parseInt((b.match(/-(\d+)\.png$/i) || [])[1] || '0', 10);
        return na - nb;
      });
    const pages = [];
    for (let i = 0; i < files.length; i++) pages.push({ page: i + 1, file: path.join(tmpDir, files[i]) });
    return { tmpDir, pages };
  } catch (e) {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

/**
 * ImageMagick: на проде `/usr/bin/convert`, на Windows — `magick`.
 * Переменная `IMAGEMAGICK_CONVERT` перекрывает путь (тот же ключ, что в
 * pdf-ocr.js) — на контуре без ImageMagick в PATH конвертации просто нет.
 */
const IMAGEMAGICK_BIN = process.env.IMAGEMAGICK_CONVERT
  || (process.platform === 'win32' ? 'magick' : '/usr/bin/convert');

/** mime скана по расширению. Нет в таблице — ветка картинок не применяется. */
function imageMimeFor(name) {
  return IMAGE_MIME_BY_EXT[path.extname(String(name || '')).toLowerCase()] || '';
}

/**
 * Скан → PNG во временной папке: первый лист, sRGB, длинная сторона ≤ edge.
 *
 * Зачем не отдавать оригинал как есть: TIFF многослойный и легко весит
 * 40 МБ — такой base64 провайдер отвергает целиком, и ход пропадает.
 * `[0]` берёт только первый лист многостраничного TIF (сканы чертежей
 * часто склеены в один файл), `-resize ...>` уменьшает только если больше.
 *
 * @param {string} srcPath
 * @param {string} tmpDir
 * @param {number} [edge] — длинная сторона, по умолчанию IMAGE_MAX_EDGE
 * @returns {Promise<string>} путь к PNG
 */
async function convertImageToPng(srcPath, tmpDir, edge) {
  const side = Number(edge) > 0 ? Math.round(Number(edge)) : IMAGE_MAX_EDGE;
  const outPath = path.join(tmpDir, 'page-' + side + '.png');
  // `-depth 8` и префикс `png24:` обязательны: ImageMagick с LIBTIFF по
  // умолчанию отдаёт 16 бит на канал, а такой PNG вчетверо тяжелее и
  // некоторыми vision-провайдерами отвергается. Проверено на проде
  // 18.11.2026: без флага — `16-bit/color RGB`, с флагом — `8-bit/color RGB`.
  await execFileP(IMAGEMAGICK_BIN, [
    String(srcPath) + '[0]',
    '-auto-orient',
    '-colorspace', 'sRGB',
    '-depth', '8',
    '-resize', side + 'x' + side + '>',
    '-strip',
    'png24:' + outPath
  ]);
  await fsp.access(outPath);
  return outPath;
}

/**
 * Скан (PNG/JPG/WEBP/TIF) → одна страница vision в том же конверте, что
 * отдаёт PDF-ветка: `{mode:'pages', pages:[{page, mime, base64}]}`.
 *
 * ── Почему отдельная ветка (FAIL-4, 18.11.2026) ──────────────────────────
 * Раньше `mode=pages` для всего, кроме PDF, отвечал «картинки страниц
 * возможны только для PDF». А сканы чертежей (.tif, .jpg, .png) — как раз
 * основной кейс «прочитай чертёж»: РП грузит их в карточку, а Мимир их не
 * видел и сочинял ответ по имени файла.
 *
 * Формат намеренно совпадает с PDF: `extractPagesForVision` в роуте
 * (`src/routes/mimir_chat_api.js`, 139) разбирает ровно `parsed.mode`,
 * `parsed.pages[].base64` и `parsed.name` — менять роут не нужно.
 *
 * ── Почему всё, кроме PNG, конвертируется в PNG ──────────────────────────
 * `extractPagesForVision` собирает data-URL с ЖЁСТКИМ `data:image/png`:
 * mime из ответа он не читает. Отдать JPEG с mime image/jpeg означало бы
 * подписать jpeg как png — провайдер отвечает «invalid image», и ход
 * теряется целиком. Поэтому PNG идёт байт-в-байт (конвертер не нужен), а
 * остальное — через ImageMagick. `sharp` в зависимостях нет ни локально,
 * ни на проде; на проде есть `/usr/bin/convert` (проверено 18.11.2026).
 * Нет конвертера — честный отказ по имени формата, а не битая картинка.
 *
 * @param {string} name — имя документа в карточке
 * @param {string} abs — путь на диске
 * @param {string} mimeHint — mime из базы/расширения
 * @returns {Promise<string>} JSON или строка «не удалось: …»
 */
async function imageAsVisionPage(name, abs, mimeHint) {
  const ext = path.extname(String(name || '')).toLowerCase();
  let mime = String(mimeHint || '').toLowerCase().split(';')[0].trim();
  if (mime === 'image/tif') mime = 'image/tiff';
  if (!/^image\//.test(mime)) mime = imageMimeFor(name);
  if (!mime) return 'не удалось: «' + name + '» не изображение — какой это формат, не определить';

  /** Прочитать страницу и собрать ответ. null — картинка не влезает в лимит. */
  const build = async (file, outMime) => {
    const buf = await fsp.readFile(file);
    if (!buf.length) return { error: 'не удалось: «' + name + '» пустой файл' };
    const base64 = buf.toString('base64');
    if (base64.length > MAX_IMAGE_BASE64) return null;
    // Лимит 3000 симв. здесь не применяется осознанно: смысл ответа — байты
    // картинки, а метаданные короткие (см. ту же логику у PDF-ветки).
    return {
      json: JSON.stringify({
        mode: 'pages',
        name,
        total_pages: 1,
        returned: 1,
        truncated: false,
        pages: [{ page: 1, mime: outMime, base64 }]
      })
    };
  };

  // ── 1. PNG отдаём как есть: конвертер не нужен, если файл уже вменяем. ──
  // Проверка размера ДО конвертации: гонять многомегабайтный скан через
  // ImageMagick без нужды — лишние секунды на каждом «прочитай чертёж».
  if (mime === 'image/png') {
    const direct = await build(abs, 'image/png');
    if (direct) return direct.error || direct.json;
    // Не влез — уйдёт в конвертацию ниже и вернётся уменьшенным.
  }

  // ── 2. Всё остальное (и слишком крупный PNG) — через ImageMagick ────────
  // `sharp` нет ни локально, ни на проде (проверено 18.11.2026);
  // `/usr/bin/convert` на проде есть. Формат пикселей обязан стать PNG:
  // роут подписывает data-URL жёстким `image/png` (extractPagesForVision).
  //
  // ── Почему ступени, а не одно уменьшение ───────────────────────────────
  // Потолок 15 МБ base64 — это требование провайдера, а вес PNG зависит от
  // содержимого: шумный скан 2400×2400 на проде дал 23 МБ base64, то есть
  // после первой ступени он всё равно не влез бы и РП получил бы отказ на
  // живом чертеже. Поэтому пробуем 2400 → 1600 → 1100: для документа это
  // всё ещё читаемо, а base64 падает примерно вчетверо за ступень.
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mimir-img-'));
  try {
    const steps = [IMAGE_MAX_EDGE, 1600, 1100];
    for (const edge of steps) {
      const pngPath = await convertImageToPng(abs, tmpDir, edge);
      const conv = await build(pngPath, 'image/png');
      if (conv) return conv.error || conv.json;
      await fsp.rm(pngPath, { force: true }).catch(() => {});
    }
    return 'не удалось: «' + name + '» — картинка больше 15 МБ base64 даже после '
      + 'уменьшения до ' + steps[steps.length - 1] + ' px (провайдер отвергнет запрос). '
      + 'Запросите mode=text или пришлите скан меньшего размера.';
  } catch (e) {
    const tif = ext === '.tif' || ext === '.tiff';
    // Отличаем «нет конвертера» от «файл битый»: в первом случае РП нужно
    // прислать другой формат, во втором — перезалить сам скан. Без этого
    // оба случая выглядели одинаково, и РП искал несуществующий пакет.
    const why = String((e && e.message) || '');
    if (/ENOENT|not recognized|не найден/i.test(why)) {
      return 'не удалось: «' + name + '» — ' + (tif ? 'TIF' : ext.replace('.', '').toUpperCase())
        + ' не поддерживается: нет конвертера (ни ImageMagick, ни sharp). '
        + 'Пришлите скан в PDF или PNG'
        + (tif ? ' либо установите ImageMagick на сервер' : '') + '.';
    }
    return 'не удалось: «' + name + '» не прочитан как картинка (' + why.slice(0, 150)
      + '). Файл повреждён или это не изображение — перезалейте скан.';
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// ТКП: ПОДГОТОВКА ДАННЫХ ДЛЯ ПРЕДПРОСМОТРА И СОЗДАНИЯ
// ═══════════════════════════════════════════════════════════════════════════

/** Копейки без плавающей пыли — та же арифметика, что в tpk-ai-draft. */
function round2(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

/**
 * Карточка тендера для ТКП: только те колонки, что реально есть в базе.
 *
 * Контакты заказчика в `tenders` живут под разными именами: на одном контуре
 * `contact_person`, на другом legacy `tender_contact` (V464). SELECT «по
 * документации» падает целиком, и Мимир вместо данных получает «column does
 * not exist». Поэтому состав берём из information_schema и подставляем
 * первый существующий кандидат — как в get_customer.
 *
 * @returns {Promise<{ok:true, tender:object}|{ok:false, error:string}>}
 */
async function tenderCardFor(db, tenderId) {
  const have = await tableColumns(db, 'tenders');
  if (!have.size) return { ok: false, error: 'таблицы tenders нет в этой базе' };

  /** Первый существующий кандидат → `t.<col>`; иначе типизированный NULL. */
  const pick = (candidates, alias, nullType) => {
    const hit = candidates.find((c) => have.has(c));
    return (hit ? 't.' + hit : 'NULL::' + (nullType || 'text')) + ' AS ' + alias;
  };

  const sel = [
    't.id',
    pick(['tender_title'], 'tender_title'),
    pick(['customer_name'], 'customer_name'),
    pick(['customer_inn'], 'customer_inn'),
    pick(['customer_address', 'address'], 'customer_address'),
    pick(['contact_name', 'tender_contact', 'contact_person'], 'contact_person'),
    pick(['contact_phone', 'tender_phone'], 'contact_phone'),
    pick(['contact_email', 'tender_email'], 'contact_email'),
    pick(['vat_pct'], 'vat_pct', 'numeric'),
    pick(['responsible_pm_id'], 'responsible_pm_id', 'integer'),
    pick(['calculator_user_id'], 'calculator_user_id', 'integer')
  ].join(', ');

  const r = await db.query(`SELECT ${sel} FROM tenders t WHERE t.id = $1 LIMIT 1`, [tenderId]);
  if (!r.rows[0]) return { ok: false, error: 'тендер #' + tenderId + ' не найден' };
  return { ok: true, tender: r.rows[0] };
}

/**
 * Собрать тело ТКП из данных тендера — БЕЗ записи в БД.
 *
 * Источник цифр — закрытый просчёт РП (`tender_rp_reviews`), а не модель:
 * цена, состав работ и НДС берутся детерминированно через `tkp-ai-draft`
 * (та же сборка, что в «Создать ТКП» из канбана и в finalize Мимира).
 * Ни одной собственной формулы денег здесь нет.
 *
 * @param {object} db
 * @param {number|string} tenderIdRaw
 * @param {'full'|'short'|string} modeRaw — short = одна сводная строка
 * @returns {Promise<object>} либо {ok:false, error}, либо готовый план
 */
/**
 * План ТКП по ЗАЯВКЕ (pre_tender_id), когда тендера ещё нет.
 *
 * Зачем (этап 0д, 23.11.2026): buildTkpPlan требует tender_id и читает
 * tender_rp_reviews. У заявки канбана ни того, ни другого нет — цена
 * живёт в tkp_quick_sessions.estimate_draft, а тендер создаётся позже.
 * РП в десктопе так может (POST /api/tkp/from-card/:cardId), агент
 * отвечал «нельзя» — ложный отказ.
 *
 * @param {object} db
 * @param {number} preTenderId
 * @param {string} modeRaw
 */
async function buildTkpPlanFromRequest(db, preTenderId, modeRaw) {
  const preId = Number(preTenderId) || 0;
  if (!preId) return { ok: false, error: 'нужен pre_tender_id' };

  let req = null;
  try {
    req = (await db.query(
      'SELECT id, customer_name, customer_inn, customer_email, contact_person, '
      + 'contact_phone, work_description, work_title, work_location, '
      + 'work_deadline, status '
      + 'FROM pre_tender_requests WHERE id = $1 LIMIT 1', [preId]
    )).rows[0];
  } catch (e) {
    return { ok: false, error: 'заявка не прочитана: ' + e.message };
  }
  if (!req) return { ok: false, error: 'заявка #' + preId + ' не найдена' };

  let sess = null;
  try {
    sess = (await db.query(
      'SELECT session_uid, estimate_draft, stage, stage_state '
      + 'FROM tkp_quick_sessions WHERE pre_tender_id = $1 '
      + 'ORDER BY (estimate_draft IS NOT NULL) DESC, id DESC LIMIT 1', [preId]
    )).rows[0];
  } catch (e) {
    return { ok: false, error: 'сессия заявки не прочитана: ' + e.message };
  }

  let ed = null;
  try {
    ed = sess && sess.estimate_draft
      ? (typeof sess.estimate_draft === 'string' ? JSON.parse(sess.estimate_draft) : sess.estimate_draft)
      : null;
  } catch (_) { ed = null; }

  if (!ed) {
    return {
      ok: false,
      error: 'по заявке #' + preId + ' нет собранной сметы — сначала посчитайте просчёт'
        + (sess ? ' (сессия ' + sess.session_uid + ', этап ' + sess.stage + ')' : ' (сессии нет)')
    };
  }

  const subtotal = Number(ed.subtotal) || Number(ed.total_without_vat) || 0;
  const vatPct = Number(ed.vat_pct) || 22;
  const total = Number(ed.total_with_vat)
    || Math.round(subtotal * (1 + vatPct / 100) * 100) / 100;
  if (!(subtotal > 0)) {
    return { ok: false, error: 'в смете заявки #' + preId + ' сумма 0 — ТКП не собрать' };
  }

  const items = Array.isArray(ed.items) ? ed.items : [];
  if (!items.length) {
    return { ok: false, error: 'в смете заявки #' + preId + ' нет позиций' };
  }

  const subject = String(ed.subject || req.work_title || req.work_description
    || 'Коммерческое предложение').slice(0, 500);
  const desc = String(ed.work_description || req.work_description || '').slice(0, 4000);

  return {
    ok: true,
    tenderId: null,
    preTenderId: preId,
    linkType: 'direct_request',
    tender: {
      customer_name: req.customer_name || null,
      customer_inn: req.customer_inn || null,
      customer_address: ed.customer_address || null,
      contact_person: req.contact_person || null,
      contact_phone: req.contact_phone || null,
      contact_email: req.customer_email || null
    },
    subject,
    description: desc,
    items,
    itemsCount: items.length,
    subtotal: Math.round(subtotal * 100) / 100,
    vatPct,
    total: Math.round(total * 100) / 100,
    deadlineText: ed.deadline ? String(ed.deadline)
      : (req.work_deadline ? String(req.work_deadline) : ''),
    paymentTerms: ed.payment_terms || 'Оплата по факту выполнения работ',
    kpVariant: 'classic',
    sessionUid: sess.session_uid
  };
}

/**
 * Создать ТКП по заявке — вынесено на уровень модуля.
 *
 * `make_tkp` в объекте HANDLERS делегирует сюда, когда пришёл
 * `pre_tender_id` без `tender_id` (этап 0д, 23.11.2026).
 */
async function makeTkpForRequest(db, user, preId, args) {
  const role = String((user && user.role) || '');
  const privileged = ['ADMIN', 'HEAD_PM', 'TO', 'HEAD_TO',
    'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'].includes(role);

  if (role !== 'ADMIN' && !privileged) {
    let allowed = false;
    try {
      const card = (await db.query(
        'SELECT owner_user_id FROM personal_kanban_cards '
        + "WHERE entity_kind = 'pre_tender' AND entity_id = $1 "
        + 'ORDER BY id DESC LIMIT 1', [preId]
      )).rows[0];
      allowed = card && Number(card.owner_user_id) === Number(user.id);
    } catch (_) { allowed = false; }
    if (!allowed) {
      return 'не удалось: нет доступа к заявке #' + preId;
    }
  }

  const plan = await buildTkpPlanFromRequest(db, preId, args && args.mode);
  if (!plan.ok) return 'не удалось: ' + plan.error;

  const existing = await db.query(
    'SELECT id, status FROM tkp WHERE pre_tender_id = $1 '
    + "AND COALESCE(status,'') NOT IN ('abandoned','cancelled','deleted') "
    + 'ORDER BY id DESC LIMIT 1', [preId]
  ).catch(() => ({ rows: [] }));
  if (existing.rows[0]) {
    return JSON.stringify({
      ok: false,
      exists: true,
      reason: 'already_exists',
      existing_id: existing.rows[0].id,
      message: 'По заявке #' + preId + ' уже есть ТКП #' + existing.rows[0].id
        + '. Откройте его или скажите «создай новый», если нужен другой вариант.'
    });
  }

  const have = await tableColumns(db, 'tkp');
  if (!have.size) return fail('DB_SCHEMA', 'не удалось: таблицы tkp нет в этой базе');

  const cols = [];
  const vals = [];
  const put = (col, val) => {
    if (!have.has(col)) return;
    cols.push(col);
    vals.push(val);
  };

  put('subject', plan.subject);
  put('tender_id', null);
  put('pre_tender_id', preId);
  put('link_type', 'direct_request');
  put('customer_name', plan.tender.customer_name || null);
  put('customer_inn', plan.tender.customer_inn || null);
  put('customer_address', plan.tender.customer_address || null);
  put('work_description', plan.description);
  put('contact_person', plan.tender.contact_person || null);
  put('contact_phone', plan.tender.contact_phone || null);
  put('contact_email', plan.tender.contact_email || null);
  put('items', JSON.stringify(plan.items));
  put('total_sum', plan.subtotal);
  put('final_sum', plan.total);
  put('deadline', plan.deadlineText);
  put('validity_days', 30);
  put('payment_terms', plan.paymentTerms);
  put('author_id', Number(user && user.id) || null);
  put('source', 'mimir_agent');
  put('status', 'draft');
  put('kp_variant', plan.kpVariant);

  if (!cols.length) return fail('DB_SCHEMA', 'не удалось: в таблице tkp нет колонок для INSERT');

  const placeholders = cols.map((_, i) => '$' + (i + 1)).join(', ');
  const sql = 'INSERT INTO tkp (' + cols.join(', ') + ') VALUES ('
    + placeholders + ') RETURNING id';

  let ins;
  try {
    ins = await db.query(sql, vals);
  } catch (e) {
    return 'не удалось: ТКП по заявке не создан — ' + (e && e.message ? e.message : 'ошибка БД');
  }

  const tkpId = ins.rows[0] && ins.rows[0].id;
  return JSON.stringify({
    ok: true,
    tkp_id: tkpId,
    pre_tender_id: preId,
    link_type: 'direct_request',
    items_count: plan.itemsCount,
    total_sum: plan.subtotal,
    final_sum: plan.total,
    message: 'ТКП по заявке создан (черновик). Полный текст — в карточке заявки.'
  });
}

async function buildTkpPlan(db, tenderIdRaw, modeRaw) {
  const tenderId = Number(tenderIdRaw) || 0;
  if (!tenderId) return { ok: false, error: 'нужен tender_id' };
  const mode = String(modeRaw || 'full').toLowerCase() === 'short' ? 'short' : 'full';

  const card = await tenderCardFor(db, tenderId);
  if (!card.ok) return card;
  const tender = card.tender;

  let review = null;
  try {
    // `analysis_finalized_at` появилась в V279; на непрокаченном контуре
    // сортировка по ней валит весь запрос. Тогда падаем на порядок по id —
    // берём самый свежий просчёт, а не «никакого».
    const r = await db.query(
      `SELECT * FROM tender_rp_reviews
        WHERE tender_id = $1
        ORDER BY (analysis_finalized_at IS NOT NULL) DESC, id DESC
        LIMIT 1`,
      [tenderId]
    ).catch(() => db.query(
      `SELECT * FROM tender_rp_reviews WHERE tender_id = $1 ORDER BY id DESC LIMIT 1`,
      [tenderId]
    ));
    review = r.rows[0] || null;
  } catch (e) {
    return { ok: false, error: 'просчёт не прочитан: ' + e.message };
  }
  if (!review) {
    return { ok: false, error: 'по тендеру #' + tenderId + ' нет просчёта РП — цену для ТКП брать не из чего' };
  }
  // Тот же гейт, что у POST /api/tkp: отклонённый или нерассмотренный
  // директором просчёт не превращается в клиентский документ.
  if (review.director_review_status === 'rejected') {
    return { ok: false, error: 'просчёт РП отклонён директором — ТКП по этому тендеру не формируется' };
  }
  if (review.director_review_status === 'pending') {
    return { ok: false, error: 'просчёт РП ждёт решения директора — ТКП можно сформировать после решения' };
  }

  const aiDraft = require('./tkp-ai-draft');
  const pricing = aiDraft.readPricing(review, tender);
  if (!(Number(pricing.priceNoVat) > 0)) {
    return { ok: false, error: 'в просчёте нет цены без НДС — ТКП получится с нулевой суммой' };
  }

  const workNames = aiDraft.collectWorkNames(pricing, review);
  const techPlan = aiDraft.readTechPlan(review, pricing);
  const summaryName = aiDraft.pickWorkTitle(tender.tender_title)
    || 'Выполнение работ по техническому заданию';

  const items = mode === 'full'
    ? aiDraft.buildItemizedClientItems({ pricing, techPlan, workNames })
    : aiDraft.buildClientItems(pricing, { summaryName });
  if (!Array.isArray(items) || !items.length) {
    return { ok: false, error: 'позиции КП не собрались — в просчёте нет состава работ' };
  }

  const subtotal = round2(items.reduce((s, it) => s + (Number(it.total) || 0), 0));
  if (!(subtotal > 0)) {
    return { ok: false, error: 'сумма строк КП нулевая — ТКП не создаём' };
  }
  // Сверка с просчётом до записи. Строки собираются ровно на цену без НДС,
  // и если это перестало выполняться — дефект сборки, а не повод сохранить
  // документ с «ценой из воздуха» (гейт _reconcileWithReview в routes/tkp.js).
  if (Math.abs(subtotal - Number(pricing.priceNoVat)) >= 0.02) {
    return {
      ok: false,
      error: 'сумма строк КП (' + money(subtotal) + ') не сходится с ценой просчёта ('
        + money(pricing.priceNoVat) + ') — ТКП не создаём'
    };
  }
  const vat = aiDraft.vatFromBase(subtotal, pricing.vatPct);

  const paymentTerms = pricing.paymentTerms || aiDraft.CONST.PAYMENT_DEFAULT;
  const days = Number(pricing.durationDays) || 0;
  const bySchedule = /график/i.test(String(pricing.durationBasis || ''));
  const deadlineText = days > 0
    ? ('Срок выполнения — ' + days
      + (bySchedule ? ' календарных дней по графику заказчика.' : ' рабочих дней.')).slice(0, 100)
    : null;
  const description = String(aiDraft.defaultDescription(tender, pricing, workNames) || '')
    .slice(0, 4000) || null;

  // ── Гейт чистоты клиентского документа ─────────────────────────────────
  // Тот же линтер, что в POST /api/tkp: себестоимость, ФОТ, плейсхолдеры и
  // markdown в документ заказчика не попадают. Проверяем ДО записи, иначе
  // ТКП сохранится и РП увидит утечку уже в PDF.
  {
    const clientLint = require('./client-doc-lint');
    const probe = clientLint.lintDraftFields({
      subject: summaryName,
      work_description: description,
      deadline_text: deadlineText,
      payment_terms_text: paymentTerms,
      items
    }, { skipNumbers: true });
    if (probe.blocking) {
      const detail = probe.hits
        .filter((h) => h.severity === 'block')
        .map((h) => h.field + ': ' + h.kind + ' «' + h.phrase + '»')
        .slice(0, 5)
        .join('; ');
      return { ok: false, error: 'в тексте ТКП есть недопустимые фрагменты — ' + detail };
    }
  }

  // Технический блок для заказчика — состав бригады и МТР БЕЗ цен.
  // Внутренние суммы (ФОТ, амортизация, накладные) сюда не попадают.
  const sched = (techPlan && techPlan.schedule) || {};
  const tech = {
    crew: (Array.isArray(techPlan.crew) ? techPlan.crew : [])
      .map((c) => ({ role: firstOf(c.role, c.role_name), count: Number(c.count) || 0 }))
      .filter((c) => c.role && c.count > 0),
    mtr: (Array.isArray(techPlan.mtr) ? techPlan.mtr : [])
      .map((m) => ({ name: firstOf(m.name, m.title), qty: m.qty, unit: m.unit || null }))
      .filter((m) => m.name && !/уточнить|уточняется|TBD|TODO|не заполнено|пример/i.test(m.name)),
    work_days: Number(sched.work_days) || days || null,
    calendar_days: Number(sched.calendar_days) || (bySchedule ? days : null),
    trip_count: Number(sched.trip_count) || null,
    shifts_per_day: Number(sched.shift_mode) || null,
    shift_hours: Number(sched.shift_hours) || null,
    man_hours: Number(techPlan.man_hours_total) || null
  };

  const itemsPayload = {
    items,
    vat_pct: pricing.vatPct,
    subtotal,
    vat_sum: vat.vat,
    total_with_vat: vat.total,
    payment_terms: paymentTerms,
    tech,
    meta: {
      source: 'mimir_agent',
      mode,
      generated_at: new Date().toISOString(),
      // Откуда взята цена — чтобы при разборе не гадать.
      review_id: review.id || null,
      price_no_vat: pricing.priceNoVat
    }
  };

  return {
    ok: true,
    tenderId,
    mode,
    tender,
    // subject — VARCHAR(500), work_description — TEXT. Обрезка по колонке.
    subject: String(summaryName).slice(0, 500),
    description,
    items: itemsPayload,
    itemsCount: items.length,
    subtotal,
    total: vat.total,
    vatPct: pricing.vatPct,
    deadlineText,
    paymentTerms,
    // КП всегда классической формы. `kp_variant = 'full'` переключает печать
    // на шаблон full-kp-nika-tpl.docx, который берёт строки из `items.full`
    // (собирается только вместе с текстом модели в buildAiDraft). Здесь текст
    // не генерируется — значит и полного payload нет: с 'full' документ
    // напечатал бы пустую таблицу и «ИТОГО 0,00». Разница режимов — в
    // детализации таблицы (разбивка по работам против одной сводной строки).
    kpVariant: 'classic'
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// ТКП: ВЫБОР СУЩЕСТВУЮЩЕГО, ПРАВКА, ОТПРАВКА
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Статусы ТКП, которые не показываем РП: отменённые и удалённые.
 *
 * Зачем список, а не «WHERE status <> 'abandoned'»: колонка `status` — text
 * без справочника (V031 + ручные ALTER'ы на проде), поэтому набор значений
 * сложился исторически: draft / sent / abandoned, а `cancelled` и `deleted`
 * встречаются в чужих контурах. Хардкод одного значения молча показал бы
 * «отменённое» ТКП как действующее — ровно тот дефект, который чиним.
 */
const TKP_HIDDEN_STATUSES = ['abandoned', 'cancelled', 'canceled', 'deleted'];

/**
 * Строка `variants` для выбора в чате.
 *
 * Формат — один на `make_tkp` (дубль-чек), `list_tkp` и `open_tkp`: фронт
 * рисует по нему карточку, и расхождение полей ломало бы рендер у одного из
 * трёх инструментов.
 *
 * @param {object} row — строка из tkp (уже с author_name)
 * @returns {object}
 */
function tkpVariantRow(row) {
  const r = row || {};
  const id = Number(r.id) || 0;
  return {
    id,
    status: firstOf(r.status) || null,
    kp_variant: firstOf(r.kp_variant) || 'classic',
    // Тема до 80 символов: в карточке выбора длинная строка рвёт вёрстку,
    // а различать варианты хватает начала.
    subject: (firstOf(r.subject) || 'без темы').slice(0, 80),
    // total_sum — БЕЗ НДС, final_sum — С НДС. Это канон D-173/D-181, и
    // путать их в выборе нельзя: РП назовёт заказчику не ту сумму.
    total_sum: r.total_sum != null ? Number(r.total_sum) : null,
    final_sum: r.final_sum != null ? Number(r.final_sum) : null,
    has_pdf: !!firstOf(r.pdf_path),
    pdf_url: id ? '/api/tkp/' + id + '/pdf' : null,
    created_at: r.created_at || null,
    author_name: firstOf(r.author_name) || null
  };
}

/**
 * Все ТКП тендера без отменённых + сколько скрыто.
 *
 * Параметризованный запрос: tender_id приходит от модели.
 * JOIN с users нужен для `author_name` — без него в списке выбора не видно,
 * кто готовил вариант, а на тендере их бывает несколько.
 *
 * @param {object} db
 * @param {number} tenderId
 * @returns {Promise<{variants:Array<object>, hidden_count:number}>}
 */
async function tkpVariantsForTender(db, tenderId) {
  // Состав колонок — по факту схемы: `final_sum`, `kp_variant` и `pdf_path`
  // добавлялись на проде вручную и в миграциях отсутствуют. SELECT «по
  // документации» на непрокаченной базе падает целиком, и выборщик списка
  // молча показал бы «ТКП нет» — то есть создал дубль. Поэтому недостающие
  // колонки подменяем NULL, а не роняем запрос.
  const have = await tableColumns(db, 'tkp').catch(() => new Set(['id']));
  const col = (name, alias, cast) => (have.has(name)
    ? 't.' + name
    : 'NULL::' + (cast || 'text') + ' AS ' + alias);
  const sel = [
    't.id',
    col('subject', 'subject'),
    col('status', 'status'),
    col('kp_variant', 'kp_variant'),
    col('total_sum', 'total_sum', 'numeric'),
    col('final_sum', 'final_sum', 'numeric'),
    col('pdf_path', 'pdf_path'),
    col('created_at', 'created_at', 'timestamp'),
    have.has('author_id') ? 'u.name AS author_name' : 'NULL::text AS author_name'
  ].join(', ');
  const r = await db.query(
    `SELECT ${sel}
       FROM tkp t
       LEFT JOIN users u ON ${have.has('author_id') ? 'u.id = t.author_id' : 'false'}
      WHERE t.tender_id = $1
      ORDER BY t.id DESC
      LIMIT 50`,
    [tenderId]
  );
  const variants = [];
  let hidden = 0;
  for (const row of r.rows || []) {
    const st = String(row.status || '').toLowerCase();
    if (TKP_HIDDEN_STATUSES.includes(st)) { hidden += 1; continue; }
    variants.push(tkpVariantRow(row));
  }
  return { variants, hidden_count: hidden };
}

/**
 * Пересчёт итога ТКП после правки — ОДНА формула на весь файл.
 *
 * ── Почему именно такой порядок ──────────────────────────────────────────
 * `total_sum` — цена работ БЕЗ НДС (канон D-173). `final_sum` — итог для
 * заказчика: база + НДС, затем скидка. Скидка применяется к сумме С НДС,
 * потому что РП торгуется с заказчиком уже по итоговой цифре («даю 5 % от
 * 18,4 млн»), а не по базе без налога.
 *
 * Копейки считаются в целых: `Math.round(сумма * 100)`. Прямое
 * `base * (1 + pct/100)` даёт 18 394 250,489999… и после toFixed выдаёт
 * копейку, которой в документе нет (класс D-181).
 *
 * @param {number} totalSum — база без НДС
 * @param {number} vatPct — ставка НДС (22 по канону, берём из items ТКП)
 * @param {number} discountPct — скидка от суммы С НДС, %
 * @returns {{total_sum:number, vat_sum:number, final_sum:number, discount_percent:number}}
 */
function tkpTotalsAfterDiscount(totalSum, vatPct, discountPct) {
  const baseKop = Math.round((Number(totalSum) || 0) * 100);
  const bp = Math.round((Number.isFinite(Number(vatPct)) ? Number(vatPct) : 22) * 100);
  const vatKop = Math.round(baseKop * bp / 10000);
  const grossKop = baseKop + vatKop;
  const disc = Number(discountPct);
  const discOk = Number.isFinite(disc) && disc > 0 && disc < 100 ? disc : 0;
  const discKop = Math.round(grossKop * Math.round(discOk * 100) / 10000);
  return {
    total_sum: baseKop / 100,
    vat_sum: vatKop / 100,
    final_sum: (grossKop - discKop) / 100,
    discount_percent: discOk
  };
}

/**
 * Ставка НДС из `items` ТКП — та же, что печатает документ.
 *
 * Колонки `vat_pct` в tkp нет: ставка лежит внутри jsonb `items`, куда её
 * положил создатель ТКП (модалка, tkp_quick, make_tkp). Брать «22 по
 * умолчанию» без чтения items нельзя: на старых ТКП там 20, и правка скидки
 * пересчитала бы итог по чужой ставке.
 *
 * @param {object|string} items — jsonb из tkp
 * @returns {number}
 */
function tkpVatPct(items) {
  let obj = items;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch (_) { obj = null; }
  }
  const p = Number(obj && obj.vat_pct);
  if (Number.isFinite(p) && p >= 0 && p <= 100) return p;
  // Ставки нет в payload — 22 % (действующая с 2026 г., как в модалке
  // и в tkp-quick/q-«_vatTotals»). Не 20: с 2026 ставка 22.
  return 22;
}

/**
 * Собрать ТКП в PDF тем же путём, что `POST /api/tkp/:id/send`.
 *
 * Порядок веток ПОВТОРЯЕТ роут (src/routes/tkp.js, 1154-1177) и не
 * «улучшается»: полное КП → шаблон «Ника»; классика → Puppeteer; иначе
 * PDFKit. Другая последовательность дала бы другой документ, чем кнопка
 * «Отправить» в карточке, — то есть РП увидел бы одно, а клиент получил другое.
 *
 * @param {object} db
 * @param {object} tkp — строка tkp
 * @param {{signature?:boolean, stamp?:boolean}} pdfOpts
 * @returns {Promise<Buffer>}
 */
/**
 * PDF коммерческого предложения для отправки клиенту.
 *
 * ── ТОЛЬКО полный ТКП на нашем бланке (правка 24.11.2026, требование РП) ──
 * Здесь был второй путь: если `kp_variant !== 'full'`, PDF собирался
 * `pdf-generator.generateTkpPdf` — самописной HTML-вёрсткой без фирменного
 * бланка. Та форма клиенту не годится: РП получил на почту документ не того
 * вида. Требование: «наша форма — та, что в полном ТКП с красным лого».
 *
 * Поэтому неправильную форму убрали совсем: собираем ТОЛЬКО через
 * `tkp-full-kp` (шаблон `templates/full-kp-nika-tpl.docx`). Если вариант
 * не `full` — честный отказ с указанием, что сделать, а не подмена документа.
 *
 * @param {object} db
 * @param {object} tkp — строка tkp (нужны id и kp_variant)
 * @param {{signature?:boolean, stamp?:boolean}} pdfOpts
 * @returns {Promise<Buffer>}
 */
async function buildTkpPdfBuffer(db, tkp, pdfOpts) {
  const opts = pdfOpts || {};
  const variant = String((tkp && tkp.kp_variant) || '').toLowerCase();

  // Оба варианта — НАШ бланк `full-kp-nika-tpl.docx` (красное лого):
  //   full    — полное КП, все разделы;
  //   classic — короткая форма того же шаблона.
  // Отказ только для мусорных/неизвестных значений, чтобы не подсунуть клиенту
  // документ другого вида.
  const known = variant === '' || variant === 'full' || variant === 'classic';
  if (!known) {
    throw new Error('неизвестный вариант КП «' + variant
      + '». Клиенту отправляется только наш бланк (полное или короткое КП) — '
      + 'проверьте карточку ТКП и отправьте заново');
  }

  const fullKp = require('./tkp-full-kp');
  let buf = null;
  try {
    buf = await fullKp.generateFullKpPdf(tkp.id, Object.assign({}, opts, {
      variant: variant === 'classic' ? 'classic' : 'full'
    }));
  } catch (e) {
    // LibreOffice недоступен → DOCX собран, PDF нет. Отправлять нечего,
    // поэтому честный отказ с подсказкой, а не подмена формы.
    if (e && e.code === 'pdf_converter_unavailable') {
      throw new Error('PDF на бланке не собрался: конвертер DOCX→PDF недоступен. '
        + 'КП в Word собрано — его можно скачать из карточки');
    }
    throw new Error('PDF на бланке не собрался: '
      + String((e && e.message) || 'ошибка рендера').slice(0, 160));
  }
  if (!buf || !buf.length) {
    throw new Error('PDF на бланке пустой — отправлять нечего');
  }
  return buf;
}

// ═══════════════════════════════════════════════════════════════════════════
// ПИСЬМО: ЧЕРНОВИК С ИСХОДЯЩИМ НОМЕРОМ
// ═══════════════════════════════════════════════════════════════════════════

/** Текст письма → HTML-абзацы. Экранирование обязательно: текст идёт в PDF. */
function plainToHtml(text) {
  const esc = (s) => String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const paras = String(text || '').split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
  return paras.map((p) => '<p>' + esc(p).replace(/\n/g, '<br/>') + '</p>').join('');
}

/**
 * Адресат письма: тендер, заявка или только e-mail из аргументов.
 * @returns {Promise<{ok:true, counterparty:string|null, email:string|null}|{ok:false, error:string}>}
 */
async function letterRecipient(db, args) {
  const tenderId = Number(args.tender_id) || 0;
  const preTenderId = Number(args.pre_tender_id) || 0;

  if (tenderId) {
    const card = await tenderCardFor(db, tenderId);
    if (!card.ok) return card;
    // ── ДЕФЕКТ 03.12.2026: письмо падало на выборе адресата ──────────────
    // Читали `card.tender.contact_email`, а в `tenders` такой колонки НЕТ
    // (проверено information_schema: единственная email-колонка — `tender_email`).
    // Живой прогон ответил `column "contact_email" does not exist`, то есть
    // `send_letter` по тендеру не работал вообще: ни черновик, ни отправка.
    // Берём реальную колонку и запасные варианты, не полагаясь на одну.
    const t = card.tender || {};
    return {
      ok: true,
      counterparty: firstOf(t.customer_name) || null,
      email: firstOf(t.tender_email, t.contact_email, t.email) || null
    };
  }

  if (preTenderId) {
    const have = await tableColumns(db, 'pre_tender_requests');
    if (!have.size) return { ok: false, error: 'таблицы pre_tender_requests нет в этой базе' };
    const sel = [
      'id',
      have.has('customer_name') ? 'customer_name' : 'NULL::text AS customer_name',
      have.has('customer_email') ? 'customer_email' : 'NULL::text AS customer_email'
    ].join(', ');
    const r = await db.query(`SELECT ${sel} FROM pre_tender_requests WHERE id = $1 LIMIT 1`, [preTenderId]);
    const row = r.rows[0];
    if (!row) return { ok: false, error: 'заявка #' + preTenderId + ' не найдена' };
    return {
      ok: true,
      counterparty: firstOf(row.customer_name) || null,
      email: firstOf(row.customer_email) || null
    };
  }

  return { ok: true, counterparty: null, email: null };
}

// ═══════════════════════════════════════════════════════════════════════════
// ОБЩИЕ ШАГИ АРТЕФАКТОВ И ДЕНЕГ
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Найти сессию просчёта по аргументам инструмента.
 *
 * `session_uid` приходит от модели, но РП часто знает только тендер или
 * работу. Правила поиска — те же, что у `run_analysis`: последняя сессия по
 * объекту это ровно та, которую откроет карточка.
 *
 * @returns {Promise<{ok:true, sess:object}|{ok:false, error:string}>}
 */
async function sessionForArgs(db, args, user) {
  const a = args || {};
  const uid = String(a.session_uid || '').trim();
  const tenderId = Number(a.tender_id) || 0;
  const workId = Number(a.work_id) || 0;
  const userId = Number(user && user.id) || 0;

  // Колонки читаем по факту: на непрокаченном контуре нет stage_state (V468),
  // и SELECT «по документации» упал бы целиком.
  const have = await tableColumns(db, 'tkp_quick_sessions');
  if (!have.size) return { ok: false, error: 'таблицы tkp_quick_sessions нет в этой базе' };
  const sel = [
    'session_uid',
    'tender_id',
    'pre_tender_id',
    'parent_work_id',
    have.has('stage') ? 'stage' : 'NULL::text AS stage',
    have.has('stage_state') ? 'stage_state' : 'NULL::jsonb AS stage_state',
    have.has('stage_version') ? 'stage_version' : 'NULL::integer AS stage_version',
    have.has('estimate_draft') ? 'estimate_draft' : 'NULL::jsonb AS estimate_draft',
    have.has('chat_messages') ? 'chat_messages' : 'NULL::jsonb AS chat_messages'
  ].join(', ');

  let sql;
  let params;
  if (uid) {
    sql = `SELECT ${sel} FROM tkp_quick_sessions WHERE session_uid = $1 LIMIT 1`;
    params = [uid];
  } else if (tenderId) {
    // ── Своя сессия приоритетнее чужой (дефект 04.12.2026) ───────────────
    // Жалоба Дениса (привлечённый РП, не дежурный): «Мимир пишет в карточку
    // не у меня». Причина — `ORDER BY id DESC LIMIT 1` без фильтра автора:
    // по тендеру бывает несколько сессий (дежурный РП, привлечённый,
    // пересдача), и Мимир брал самую свежую, чью бы она ни была. На проде
    // таких тендеров пять, включая #2197/#2210/#2215, где работают
    // 4705 и 3474.
    //
    // Порядок: сначала СВОЯ (author_id = текущий), затем сессия, где он
    // соисполнитель просчёта, и только потом общая по объекту. Так
    // привлечённый РП попадает в свою карточку, а не в карточку дежурного.
    sql = `SELECT ${sel} FROM tkp_quick_sessions WHERE tender_id = $1
            ORDER BY (author_id = $2) DESC, id DESC LIMIT 1`;
    params = [tenderId, userId];
  } else if (workId) {
    sql = `SELECT ${sel} FROM tkp_quick_sessions WHERE parent_work_id = $1
            ORDER BY (author_id = $2) DESC, id DESC LIMIT 1`;
    params = [workId, userId];
  } else {
    return { ok: false, error: 'нужен session_uid, tender_id или work_id' };
  }

  const r = await db.query(sql, params).catch((e) => ({ rows: [], __err: e }));
  if (r.__err) return { ok: false, error: 'сессия не прочитана — ' + (r.__err.message || 'ошибка БД') };
  const sess = r.rows[0];
  if (!sess) {
    return {
      ok: false,
      notFound: true,
      error: uid
        ? 'сессии ' + uid + ' нет'
        : 'по ' + (tenderId ? 'тендеру #' + tenderId : 'работе #' + workId)
          + ' нет сессии просчёта — сначала создайте её в карточке'
    };
  }
  return { ok: true, sess };
}

/**
 * Смета сессии: сначала из плана просчёта, потом сохранённый черновик.
 *
 * Логика ровно та, что была внутри `run_calc`. Вынесена сюда, чтобы Excel и
 * отчёт не собирали свою копию: разъехавшиеся сборки дают «две разные сметы»
 * на одни и те же входные данные.
 *
 * @returns {Promise<{ok:true, smeta:object, source:string}|{ok:false, error:string}>}
 */
async function buildSmetaForSession(db, sess) {
  const st = (sess.stage_state && typeof sess.stage_state === 'object') ? sess.stage_state : {};
  const calc = (st.calc && typeof st.calc === 'object') ? st.calc : {};
  // ── План из `edit_plan` тоже считается (02.12.2026) ────────────────────
  // `edit_plan` пишет в `state.calc_plan`, а сборка сметы читала только
  // `state.calc.crew`. Из-за этого «задай план → пришли Excel» падало на
  // «смета не собрана», хотя план был задан. Подставляем недостающее.
  const planObj = (st.calc_plan && typeof st.calc_plan === 'object') ? st.calc_plan
    : ((st.plan && typeof st.plan === 'object') ? st.plan : {});
  for (const k of ['work_days', 'shifts_per_day', 'shift_hours', 'trip_count']) {
    const fromPlan = { work_days: 'period_days' }[k] || k;
    if (calc[k] == null && planObj[fromPlan] != null) calc[k] = planObj[fromPlan];
  }
  if (!Array.isArray(calc.crew) || !calc.crew.length) {
    const stCrew = (st.crew && typeof st.crew === 'object') ? st.crew : {};
    if (Array.isArray(stCrew.roles) && stCrew.roles.length) calc.crew = stCrew.roles;
  }
  if (calc.crews == null && planObj.max_crews != null) calc.crews = planObj.max_crews;
  const planCrew = Array.isArray(calc.crew) ? calc.crew : [];
  const dvPositions = Array.isArray(st.positions) ? st.positions : [];

  let smeta = null;
  let source = null;

  // ── Путь 1: план есть → пересобираем движком ──────────────────────────
  if (planCrew.length && dvPositions.length) {
    try {
      const workNorms = require('./work-norms');
      let settings = {};
      try {
        const globals = await workNorms.loadGlobals(db);
        settings = workNorms.globalsToCalcSettings(globals.map) || {};
      } catch (_) { /* дефолты движка подставятся сами */ }

      const workDays = Number(calc.work_days) || null;
      const params = Object.assign({}, settings);
      if (workDays) params.work_days = Math.max(1, Math.round(workDays));
      if (!params.shifts_per_day) params.shifts_per_day = Number(calc.shifts_per_day) || 2;
      if (!params.shift_hours) params.shift_hours = Number(calc.shift_hours) || 12;
      const manHours = Number(calc.man_hours) || 0;
      if (manHours > 0) params.man_hours = manHours;
      const tripCount = Number(calc.trip_count) || 0;
      if (tripCount > 0) params.trip_count = tripCount;

      // Перечень работ: объём задаёт срок, поэтому позиции ДВ обязательны.
      const byId = new Map();
      dvPositions.forEach((p) => {
        if (!p) return;
        if (p.id != null) byId.set(String(p.id), p);
        if (p.position_id != null) byId.set(String(p.position_id), p);
      });
      const works = (Array.isArray(calc.positions) ? calc.positions : []).map((c) => {
        const dv = byId.get(String(c && c.position_id)) || {};
        return {
          name: c && c.name ? c.name : (dv.name || 'Работа'),
          unit: dv.unit || null,
          volume: Number(dv.volume) || null,
          people: Number(c && c.people) || null,
          days: Number(c && c.days) || null,
          norm_code: (dv.norm && dv.norm.code) || null,
          volume_source: dv.volume_source || null,
          approved: !!(c && c.approved)
        };
      });

      const meta = {
        template: 'asgard_v1',
        params,
        crew: planCrew,
        mtr: resolveSessionMtr(st, calc).mtr,
        works,
        schedule: {
          duration_days: workDays,
          crews: Number(calc.crews) || 1,
          shifts_per_day: params.shifts_per_day,
          shift_hours: params.shift_hours,
          trip_count: Number(params.trip_count) || 1
        },
        meta: { work_duration_days: workDays, crews: Number(calc.crews) || 1 },
        filled_by: 'mimir_chat',
        updated_at: new Date().toISOString()
      };

      const asgardSmeta = require('./asgard-smeta');
      smeta = asgardSmeta.recalcAsgardSmeta(meta);
      source = 'calc_plan';
    } catch (_) {
      smeta = null;
    }
  }

  // ── Путь 2: плана нет — берём сохранённый черновик ────────────────────
  if (!smeta && sess.estimate_draft && typeof sess.estimate_draft === 'object') {
    smeta = sess.estimate_draft;
    source = 'estimate_draft';
  }

  if (!smeta) {
    return {
      ok: false,
      error: 'смета не собрана — в сессии нет ни плана просчёта (бригада/сроки), '
        + 'ни черновика расчёта. Сначала выполните план просчёта в карточке'
    };
  }
  return { ok: true, smeta, source };
}

/**
 * What-if пересчёт сметы БЕЗ записи в сессию (пакет G).
 *
 * Та же сборка, что у `run_calc` / `buildSmetaForSession`, плюс опциональные
 * overrides (бригады, срок, смены, маржа). Результат только в ответе —
 * `estimate_draft` и `stage_state` не трогаем.
 *
 * @param {object} db
 * @param {object} sess — строка tkp_quick_sessions
 * @param {{crews?:number, work_days?:number, shifts_per_day?:number, margin_pct?:number}|null} overrides
 * @returns {Promise<{ok:true, smeta:object, source:string, applied:object}|{ok:false, error:string}>}
 */
async function computeSessionSmetaReadOnly(db, sess, overrides) {
  const ovrIn = (overrides && typeof overrides === 'object' && !Array.isArray(overrides))
    ? overrides : {};
  const applied = {};
  const takeNum = (key) => {
    if (ovrIn[key] === undefined || ovrIn[key] === null || ovrIn[key] === '') return null;
    const v = Number(ovrIn[key]);
    return Number.isFinite(v) ? v : NaN;
  };
  for (const k of ['crews', 'work_days', 'shifts_per_day', 'margin_pct']) {
    const v = takeNum(k);
    if (Number.isNaN(v)) {
      return { ok: false, error: 'overrides.' + k + ' не число' };
    }
    if (v != null) applied[k] = v;
  }
  if (applied.crews != null && !(applied.crews >= 1)) {
    return { ok: false, error: 'overrides.crews — число бригад ≥ 1' };
  }
  if (applied.work_days != null && !(applied.work_days >= 1)) {
    return { ok: false, error: 'overrides.work_days — срок в днях ≥ 1' };
  }
  if (applied.shifts_per_day != null && !(applied.shifts_per_day >= 1)) {
    return { ok: false, error: 'overrides.shifts_per_day — смен в сутки ≥ 1' };
  }
  if (applied.margin_pct != null && !(applied.margin_pct > 0 && applied.margin_pct < 100)) {
    return { ok: false, error: 'overrides.margin_pct — проценты больше 0 и меньше 100' };
  }

  // Клон: любые мутации calc/params остаются локальными.
  let stRaw = sess && sess.stage_state;
  if (typeof stRaw === 'string') {
    try { stRaw = JSON.parse(stRaw); } catch (_) { stRaw = {}; }
  }
  let draftRaw = sess && sess.estimate_draft;
  if (typeof draftRaw === 'string') {
    try { draftRaw = JSON.parse(draftRaw); } catch (_) { draftRaw = null; }
  }
  const st = JSON.parse(JSON.stringify((stRaw && typeof stRaw === 'object') ? stRaw : {}));
  const draft = (draftRaw && typeof draftRaw === 'object')
    ? JSON.parse(JSON.stringify(draftRaw)) : null;

  const calc = (st.calc && typeof st.calc === 'object') ? st.calc : {};
  st.calc = calc;
  const planObj = (st.calc_plan && typeof st.calc_plan === 'object') ? st.calc_plan
    : ((st.plan && typeof st.plan === 'object') ? st.plan : {});
  for (const k of ['work_days', 'shifts_per_day', 'shift_hours', 'trip_count']) {
    const fromPlan = { work_days: 'period_days' }[k] || k;
    if (calc[k] == null && planObj[fromPlan] != null) calc[k] = planObj[fromPlan];
  }
  if (!Array.isArray(calc.crew) || !calc.crew.length) {
    const stCrew = (st.crew && typeof st.crew === 'object') ? st.crew : {};
    if (Array.isArray(stCrew.roles) && stCrew.roles.length) calc.crew = stCrew.roles;
  }
  if (calc.crews == null && planObj.max_crews != null) calc.crews = planObj.max_crews;

  // Структурные overrides — в calc (и в calc_plan, если он есть).
  if (applied.crews != null) {
    calc.crews = Math.max(1, Math.round(applied.crews));
    if (st.calc_plan && typeof st.calc_plan === 'object') st.calc_plan.max_crews = calc.crews;
  }
  if (applied.work_days != null) {
    calc.work_days = Math.max(1, Math.round(applied.work_days));
    if (st.calc_plan && typeof st.calc_plan === 'object') st.calc_plan.period_days = calc.work_days;
  }
  if (applied.shifts_per_day != null) {
    calc.shifts_per_day = Math.max(1, Number(applied.shifts_per_day));
    if (st.calc_plan && typeof st.calc_plan === 'object') {
      st.calc_plan.shifts_per_day = calc.shifts_per_day;
    }
  }

  const structural = applied.crews != null || applied.work_days != null
    || applied.shifts_per_day != null;
  const planCrew = Array.isArray(calc.crew) ? calc.crew : [];
  const dvPositions = Array.isArray(st.positions) ? st.positions : [];
  if (structural && !(planCrew.length && dvPositions.length)) {
    return {
      ok: false,
      error: 'для what-if по бригадам/сроку/сменам нужен план просчёта '
        + '(бригада + позиции ДВ). Сначала edit_plan / разбор, потом preview_calc'
    };
  }

  const built = await buildSmetaForSession(db, {
    session_uid: sess.session_uid,
    stage_state: st,
    estimate_draft: draft
  });
  if (!built.ok) return built;

  // Финансовые ключи из черновика — как в run_calc: иначе what-if
  // «маржа 30» считался бы от дефолтов, а не от уже правленных финансов.
  let smeta = built.smeta;
  let source = built.source;
  try {
    const asgardSmeta = require('./asgard-smeta');
    let draftParams = (draft && draft.params && typeof draft.params === 'object')
      ? draft.params : null;
    if (!draftParams && smeta && smeta.params && typeof smeta.params === 'object') {
      draftParams = smeta.params;
    }
    const FIN_KEYS = [
      'margin_pct', 'markup', 'markup_chosen', 'material_markup',
      'overhead', 'overhead_pct', 'income_tax', 'tax_rate', 'discount'
    ];
    if (source === 'calc_plan' && draftParams) {
      const meta = asgardV1FromDraft(smeta);
      meta.params = meta.params && typeof meta.params === 'object' ? meta.params : {};
      for (const k of FIN_KEYS) {
        if (draftParams[k] != null) meta.params[k] = draftParams[k];
      }
      if (draftParams.markup == null) delete meta.params.markup_chosen;
      if (applied.work_days != null) {
        meta.params.work_days = Math.max(1, Math.round(applied.work_days));
      }
      if (applied.shifts_per_day != null) {
        meta.params.shifts_per_day = Number(applied.shifts_per_day);
      }
      if (applied.crews != null) {
        meta.schedule = Object.assign({}, meta.schedule || {}, { crews: Math.round(applied.crews) });
        meta.meta = Object.assign({}, meta.meta || {}, { crews: Math.round(applied.crews) });
      }
      smeta = asgardSmeta.recalcAsgardSmeta(meta);
    }

    if (applied.margin_pct != null) {
      const form = asgardV1FromDraft(smeta);
      form.params = form.params && typeof form.params === 'object' ? form.params : {};
      const baseForTarget = asgardSmeta.recalcAsgardSmeta(form);
      const cost = Number(baseForTarget.totals && baseForTarget.totals.cost) || 0;
      if (!(cost > 0)) {
        return {
          ok: false,
          error: 'себестоимость в смете не посчитана — маржу what-if считать не от чего'
        };
      }
      const target = round2(cost / (1 - applied.margin_pct / 100));
      const solved = solveMarkupForPrice(baseForTarget, target);
      if (!solved.ok) return { ok: false, error: solved.error };
      form.params.markup = solved.markup;
      form.params.markup_chosen = 1;
      smeta = asgardSmeta.recalcAsgardSmeta(form);
      source = source || 'estimate_draft';
    }
  } catch (e) {
    return {
      ok: false,
      error: 'пересчёт what-if не выполнен — ' + (e && e.message ? e.message : 'ошибка движка')
    };
  }

  return { ok: true, smeta, source, applied };
}

/** Нормализация имени позиции для сверки ДВ ↔ xlsx заказчика. */
function normalizeDvName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-z0-9а-я]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Нормализация единицы измерения (м2 / м² / кв.м → м2). */
function normalizeUnit(u) {
  let s = String(u || '').toLowerCase().replace(/ё/g, 'е').trim();
  if (!s) return '';
  s = s.replace(/\s+/g, '');
  s = s.replace(/м²|кв\.?м\.?|м2\.?/g, 'м2');
  s = s.replace(/м³|куб\.?м\.?|м3\.?/g, 'м3');
  s = s.replace(/шт\.?/g, 'шт');
  s = s.replace(/чел\.?ч\.?|чел\*ч|чел×ч/g, 'челч');
  return s;
}

/**
 * Разобрать xlsx/csv заказчика в строки {name, qty, unit}.
 * Строки без имени пропускаем. Ничего не выдумываем.
 *
 * @param {Buffer} buf
 * @param {string} fileName
 * @returns {Promise<{ok:true, rows:Array}|{ok:false, error:string}>}
 */
async function parseCustomerSheetRows(buf, fileName) {
  const name = String(fileName || '').toLowerCase();
  const out = [];

  const pushRow = (nm, qty, unit) => {
    const nameStr = String(nm || '').trim();
    if (!nameStr) return;
    // Служебные/итоги — не позиции ДВ.
    if (/^(итого|всего|сумма|№|n|name|наименование|работа|позиция)\b/i.test(nameStr)
      && (qty == null || qty === '')) return;
    let q = qty;
    if (typeof q === 'string') {
      q = q.replace(/\s+/g, '').replace(',', '.');
    }
    const n = Number(q);
    out.push({
      name: nameStr,
      qty: Number.isFinite(n) ? n : null,
      unit: unit != null && String(unit).trim() ? String(unit).trim() : null
    });
  };

  if (/\.csv$/i.test(name)) {
    const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
    const raw = text.replace(/^\uFEFF/, '');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2) {
      return { ok: false, error: 'в CSV нет строк данных' };
    }
    const delim = (lines[0].split(';').length > lines[0].split(',').length) ? ';' : ',';
    const split = (line) => {
      // Простой CSV: кавычки поддерживаем без выдуманных колонок.
      const cells = [];
      let cur = '';
      let inQ = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === '"') {
          if (inQ && line[i + 1] === '"') { cur += '"'; i += 1; }
          else inQ = !inQ;
        } else if (ch === delim && !inQ) {
          cells.push(cur); cur = '';
        } else cur += ch;
      }
      cells.push(cur);
      return cells.map((c) => c.trim());
    };
    const header = split(lines[0]).map((h) => h.toLowerCase());
    let iName = header.findIndex((h) => /наимен|работ|позиц|name|описан|номенклат/.test(h));
    let iQty = header.findIndex((h) => /кол|объ[её]м|qty|volume|колич/.test(h));
    let iUnit = header.findIndex((h) => /ед\.?|unit|изм/.test(h));
    if (iName < 0) iName = 0;
    if (iQty < 0) iQty = Math.min(1, header.length - 1);
    if (iUnit < 0) iUnit = Math.min(2, header.length - 1);
    for (let r = 1; r < lines.length; r += 1) {
      const cells = split(lines[r]);
      if (!cells.length) continue;
      pushRow(cells[iName], cells[iQty], cells[iUnit]);
    }
    return { ok: true, rows: out };
  }

  if (/\.xls$/i.test(name) && !/\.xlsx?m?$/i.test(name)) {
    return { ok: false, error: 'формат .xls не читается — нужен .xlsx или .csv' };
  }

  try {
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const ws = wb.worksheets[0];
    if (!ws) return { ok: false, error: 'в книге нет листов' };

    // Ищем строку шапки в первых 15 строках.
    let headerRow = 1;
    let iName = 0;
    let iQty = 1;
    let iUnit = 2;
    let found = false;
    const maxScan = Math.min(15, ws.rowCount || 15);
    for (let r = 1; r <= maxScan; r += 1) {
      const vals = [];
      ws.getRow(r).eachCell({ includeEmpty: false }, (cell, col) => {
        vals[col] = String(cell.value == null ? '' : (cell.text != null ? cell.text : cell.value))
          .toLowerCase();
      });
      const entries = vals.map((v, col) => ({ col, v: v || '' })).filter((x) => x.v);
      const nameCol = entries.find((x) => /наимен|работ|позиц|name|описан|номенклат/.test(x.v));
      const qtyCol = entries.find((x) => /кол|объ[её]м|qty|volume|колич/.test(x.v));
      const unitCol = entries.find((x) => /ед\.?|unit|изм/.test(x.v));
      if (nameCol && (qtyCol || unitCol)) {
        headerRow = r;
        iName = nameCol.col;
        iQty = qtyCol ? qtyCol.col : (nameCol.col + 1);
        iUnit = unitCol ? unitCol.col : (nameCol.col + 2);
        found = true;
        break;
      }
    }
    if (!found) {
      // Запасной вариант: колонки A/B/C без шапки — только если в A текст, в B число.
      headerRow = 0;
      iName = 1; iQty = 2; iUnit = 3;
    }

    const start = headerRow + 1;
    const last = ws.rowCount || start;
    for (let r = start; r <= last; r += 1) {
      const row = ws.getRow(r);
      const cellVal = (col) => {
        const c = row.getCell(col);
        if (c.value == null) return '';
        if (typeof c.value === 'object' && c.value.result != null) return c.value.result;
        if (typeof c.value === 'object' && c.value.richText) {
          return c.value.richText.map((t) => t.text).join('');
        }
        if (typeof c.value === 'object' && c.value.text) return c.value.text;
        return c.value;
      };
      pushRow(cellVal(iName), cellVal(iQty), cellVal(iUnit));
    }
    return { ok: true, rows: out };
  } catch (e) {
    return {
      ok: false,
      error: 'не удалось прочитать таблицу — ' + (e && e.message ? e.message : 'ошибка ExcelJS')
    };
  }
}

/**
 * Сверка строк заказчика с позициями ДВ сессии.
 * @returns {Array<object>}
 */
function diffDvAgainstCustomer(dvPositions, customerRows) {
  const ours = (Array.isArray(dvPositions) ? dvPositions : []).map((p, idx) => ({
    idx,
    name: String(p && (p.name || p.title) || '').trim(),
    qty: p && p.volume != null ? Number(p.volume) : (p && p.qty != null ? Number(p.qty) : null),
    unit: p && p.unit != null ? String(p.unit) : null,
    key: normalizeDvName(p && (p.name || p.title))
  })).filter((p) => p.key);

  const cust = (Array.isArray(customerRows) ? customerRows : []).map((p, idx) => ({
    idx,
    name: String(p && p.name || '').trim(),
    qty: p && p.qty != null ? Number(p.qty) : null,
    unit: p && p.unit != null ? String(p.unit) : null,
    key: normalizeDvName(p && p.name)
  })).filter((p) => p.key);

  const usedOurs = new Set();
  const rows = [];
  const qtyClose = (a, b) => {
    if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b)) {
      return a == null && b == null;
    }
    const d = Math.abs(a - b);
    return d <= 0.001 || d <= Math.max(Math.abs(a), Math.abs(b)) * 1e-6;
  };

  for (const c of cust) {
    let match = null;
    for (const o of ours) {
      if (usedOurs.has(o.idx)) continue;
      if (o.key === c.key) { match = o; break; }
    }
    // Мягкое вхождение, если точного ключа нет (одна строка содержит другую).
    if (!match) {
      for (const o of ours) {
        if (usedOurs.has(o.idx)) continue;
        if (o.key.includes(c.key) || c.key.includes(o.key)) {
          if (Math.min(o.key.length, c.key.length) >= 8) { match = o; break; }
        }
      }
    }
    if (!match) {
      rows.push({
        status: 'extra',
        name: c.name,
        customer_qty: c.qty,
        our_qty: null,
        unit: c.unit,
        our_unit: null,
        customer_unit: c.unit
      });
      continue;
    }
    usedOurs.add(match.idx);
    const cu = normalizeUnit(c.unit);
    const ou = normalizeUnit(match.unit);
    if (cu && ou && cu !== ou) {
      rows.push({
        status: 'unit_mismatch',
        name: match.name || c.name,
        customer_qty: c.qty,
        our_qty: Number.isFinite(match.qty) ? match.qty : null,
        unit: match.unit || c.unit,
        our_unit: match.unit,
        customer_unit: c.unit
      });
      continue;
    }
    if (!qtyClose(
      Number.isFinite(c.qty) ? c.qty : null,
      Number.isFinite(match.qty) ? match.qty : null
    )) {
      rows.push({
        status: 'volume_mismatch',
        name: match.name || c.name,
        customer_qty: c.qty,
        our_qty: Number.isFinite(match.qty) ? match.qty : null,
        unit: match.unit || c.unit,
        our_unit: match.unit,
        customer_unit: c.unit
      });
      continue;
    }
    rows.push({
      status: 'ok',
      name: match.name || c.name,
      customer_qty: c.qty,
      our_qty: Number.isFinite(match.qty) ? match.qty : null,
      unit: match.unit || c.unit,
      our_unit: match.unit,
      customer_unit: c.unit
    });
  }

  for (const o of ours) {
    if (usedOurs.has(o.idx)) continue;
    rows.push({
      status: 'missing',
      name: o.name,
      customer_qty: null,
      our_qty: Number.isFinite(o.qty) ? o.qty : null,
      unit: o.unit,
      our_unit: o.unit,
      customer_unit: null
    });
  }
  return rows;
}

/**
 * Пересчитать итоги сметы после правки строк (этапы 1–3, 23.11.2026).
 *
 * ── Почему сами, а не через `asgard-smeta` ──────────────────────────────
 * Полный пересчёт движка подтягивает нормы, наценки и оборудование — для
 * правки одной строки это избыточно и медленно (секунды на вызов). Здесь
 * нужна арифметика: Σ строк, НДС по ставке сметы, цена с НДС.
 *
 * ── Что НЕ трогаем ──────────────────────────────────────────────────────
 * `cost` (себестоимость) оставляем как есть: правка цены строки меняет
 * ПРОДАЖНУЮ цену, а не затраты. Пересчитывать cost здесь значило бы
 * выдумать себестоимость.
 */
function recomputeSmetaTotals(smeta) {
  if (!smeta || !Array.isArray(smeta.rows)) return smeta;
  // ── Суммируем ТОЛЬКО строки с посчитанной суммой (дефект 24.11.2026) ────
  // Смета `asgard_v1` — это разделы: «A. Персонал», «B. Материалы» и т.д.
  // У строки-раздела нет `total` (это заголовок), у позиции — есть.
  // Раньше сумма бралась по всем строкам, включая разделы, и после правки
  // раздела итог становился 0: РП видел «цена 0 ₽» при живой смете.
  const priced = smeta.rows.filter((r) => r && r.total != null && Number.isFinite(Number(r.total)));
  const sum = priced.reduce((s, r) => s + Number(r.total), 0);
  const t = smeta.totals && typeof smeta.totals === 'object' ? smeta.totals : {};

  // ── Если позиций с суммой нет — НЕ обнуляем итоги ─────────────────────
  // Смета может быть собрана из секций, где сумма живёт в другом поле.
  // Обнуление превратило бы рабочую смету в «0 ₽» — это хуже, чем не
  // трогать: РП увидел бы ложную цифру вместо отказа.
  if (!priced.length) return smeta;

  const vatPct = Number(t.vat_pct != null ? t.vat_pct : (smeta.vat_pct != null ? smeta.vat_pct : 22));
  const noVat = Math.round(sum * 100) / 100;
  const withVat = Math.round(noVat * (1 + vatPct / 100) * 100) / 100;
  smeta.totals = Object.assign({}, t, {
    price_no_vat: noVat,
    price_with_vat: withVat,
    vat_sum: Math.round((withVat - noVat) * 100) / 100,
    vat_pct: vatPct
  });
  return smeta;
}

/**
 * Достать смету сессии из ПРАВИЛЬНОГО места (этап 9, дефект 24.11.2026).
 *
 * ── Почему это отдельная функция ───────────────────────────────────────────
 * Смета в проекте живёт в `tkp_quick_sessions.estimate_draft` — туда её пишет
 * десктоп (`POST /sessions/:uid/calculate`) и туда же теперь пишет `run_calc`.
 * А `edit_estimate` / `finalize_calc` / `save_to_card` искали её в
 * `stage_state.smeta`, где её НИКОГДА не было. Последствие: «собери смету» →
 * `run_calc` считает → `finalize_calc` отвечает «смета не собрана». РП не мог
 * закрыть просчёт, который агент только что посчитал.
 *
 * @param {object} db
 * @param {string} sessionUid
 * @returns {Promise<{ok:true, smeta:object, source:string, draft:object}|{ok:false, error:string}>}
 */
/**
 * Перечень МТР сессии — из ЛЮБОГО места, где он реально лежит.
 *
 * ── Зачем ──────────────────────────────────────────────────────────────────
 * Дефект 24.11.2026 (тендер 2194): `make_excel('mtr')` отвечал «в сессии нет
 * перечня МТР», хотя МТР там были — 5 позиций в `stage_state.asgard_smeta.mtr`.
 * Цепочка поиска знала только `calc.mtr` → `st.mtr` → `st.mtr_suggestions`.
 * Это тот самый случай, когда «не вижу» = баг, а не отсутствие данных.
 *
 * Порядок источников — от самого «настоящего» к гипотезам:
 *   1. `calc.mtr`                  — план просчёта, ручные правки РП;
 *   2. `asgard_smeta.mtr`          — перечень, попавший в смету и ТКП;
 *   3. `estimate_draft.mtr`        — сохранённый черновик (та же смета);
 *   4. `stage_state.mtr`           — плоская копия;
 *   5. `mtr_suggestions`           — ПРЕДЛОЖЕНИЯ анализа, не план.
 *
 * Возвращает первый непустой массив. Пустой массив — данных нет нигде.
 *
 * @param {object} st — stage_state сессии
 * @param {object} [calc] — st.calc (если уже выделен)
 * @param {object} [draft] — estimate_draft (объект или JSON-строка)
 * @returns {{mtr: Array, source: string}}
 */
function resolveSessionMtr(st, calc, draft) {
  const state = (st && typeof st === 'object') ? st : {};
  const calcObj = (calc && typeof calc === 'object') ? calc : (state.calc || {});

  let ed = draft;
  if (ed === undefined) ed = state.estimate_draft;
  if (typeof ed === 'string') { try { ed = JSON.parse(ed); } catch (_) { ed = null; } }

  const asgardMtr = (state.asgard_smeta && typeof state.asgard_smeta === 'object'
    && Array.isArray(state.asgard_smeta.mtr)) ? state.asgard_smeta.mtr : [];
  const draftMtr = (ed && typeof ed === 'object')
    ? (Array.isArray(ed.mtr) ? ed.mtr
      : (ed.asgard_smeta && Array.isArray(ed.asgard_smeta.mtr) ? ed.asgard_smeta.mtr : []))
    : [];

  const sources = [
    ['calc.mtr', calcObj.mtr],
    ['asgard_smeta.mtr', asgardMtr],
    ['estimate_draft.mtr', draftMtr],
    ['stage_state.mtr', state.mtr],
    ['mtr_suggestions', state.mtr_suggestions]
  ];
  for (const [name, arr] of sources) {
    if (Array.isArray(arr) && arr.length > 0) {
      // ── У МТР из `asgard_smeta` НЕТ id (дефект 24.11.2026) ─────────────
      // Проверено на проде: 0 из 2 сессий имели `id` у МТР-строки. Набор
      // ключей: qty, name, unit, price, source. То есть `edit_mtr` и
      // `remove_mtr` физически не за что зацепиться — модель получала
      // «Есть: undefined — Расходники» и не могла ничего исправить.
      //
      // Синтезируем СТАБИЛЬНЫЙ id из позиции и ПИШЕМ ЕГО В САМУ СТРОКУ
      // (мутация, не копия): иначе правка `row.qty` улетала бы в копию, а
      // сохранялся неизменённый массив. id детерминирован по индексу, поэтому
      // «mtr_2» указывает на ту же строку и после сохранения.
      for (let i = 0; i < arr.length; i += 1) {
        const row = arr[i];
        if (!row || typeof row !== 'object') continue;
        if (row.id == null && row.key == null) row.id = 'mtr_' + (i + 1);
      }
      return { mtr: arr, source: name };
    }
  }
  return { mtr: [], source: 'none' };
}

async function loadSessionSmeta(db, sessionUid) {
  const uid = String(sessionUid || '').trim();
  if (!uid) return { ok: false, error: 'нужен session_uid' };
  let row;
  try {
    row = (await db.query(
      'SELECT stage_state, estimate_draft FROM tkp_quick_sessions WHERE session_uid = $1 LIMIT 1',
      [uid])).rows[0];
  } catch (e) {
    return { ok: false, error: 'сессия не прочитана — ' + String(e.message || '').slice(0, 120) };
  }
  if (!row) return { ok: false, error: 'сессии ' + uid + ' нет' };

  const st = (row.stage_state && typeof row.stage_state === 'object') ? row.stage_state : {};
  let draft = row.estimate_draft;
  if (typeof draft === 'string') { try { draft = JSON.parse(draft); } catch (_) { draft = null; } }

  // Порядок: estimate_draft (канон) → stage_state.smeta (старые сессии) →
  // stage_state.calc.smeta. Первый непустой и берём.
  if (draft && typeof draft === 'object' && (Array.isArray(draft.rows) || draft.totals
    || draft.total_without_vat || draft.subtotal)) {
    return { ok: true, smeta: draft, source: 'estimate_draft', draft };
  }
  if (st.smeta && typeof st.smeta === 'object') {
    return { ok: true, smeta: st.smeta, source: 'stage_state.smeta', draft: null };
  }
  if (st.calc && typeof st.calc === 'object' && st.calc.smeta) {
    return { ok: true, smeta: st.calc.smeta, source: 'stage_state.calc.smeta', draft: null };
  }
  return { ok: false, error: 'смета не собрана — править нечего. Сначала run_calc' };
}

/** Итоги сметы для ответа инструмента — коротко. */function smetaTotalsOut(smeta) {
  const t = (smeta && smeta.totals) || {};
  return {
    price_no_vat: t.price_no_vat != null ? Number(t.price_no_vat) : null,
    price_with_vat: t.price_with_vat != null ? Number(t.price_with_vat) : null,
    vat_pct: t.vat_pct != null ? Number(t.vat_pct) : null
  };
}

/** Деньги сметы в одну выжимку — для ответов «до/после». */
function smetaMoney(smeta) {
  const t = (smeta && smeta.totals) || {};
  const cost = Number(t.cost) || 0;
  const noVat = Number(t.price_no_vat) || 0;
  const withVat = Number(t.price_with_vat) || 0;
  const margin = (cost > 0 && noVat > 0) ? ((noVat - cost) / noVat * 100) : null;
  return {
    cost: round2(cost),
    kp_no_vat: round2(noVat),
    kp_with_vat: round2(withVat),
    margin: margin != null ? Math.round(margin * 10) / 10 : null
  };
}

/**
 * Подобрать коэффициент наценки под ЦЕЛЕВУЮ цену без НДС.
 *
 * ── Почему подбор, а не «маржа = наценка» ────────────────────────────────
 * Цена в движке: материалы × material_markup + оборудование (1:1) +
 * остальная себестоимость × markup. Поэтому маржа «30 % от цены» и наценка
 * «×1.3» — РАЗНЫЕ числа: при доле материалов цена уходит от цели, и РП
 * получил бы 22 % вместо 30 %, прочитав в ответе «маржа 30 %». Это та же
 * ложь, из-за которой у инструментов появился `not_implemented`.
 *
 * Поэтому целевая цена превращается в точный коэффициент, а после пересчёта
 * сверяем достигнутое значение с целевым (расхождение больше рубля = отказ).
 *
 * @param {object} base — смета после recalc (структура цены до правки наценки)
 * @param {number} target — целевая цена без НДС
 * @returns {{ok:true, markup:number}|{ok:false, error:string}}
 */
function solveMarkupForPrice(base, target) {
  const par = (base && base.params) || {};
  const tot = (base && base.totals) || {};
  const materials = Number(tot.materials) || 0;
  const equipment = Number(tot.equipment) || 0;
  const cost = Number(tot.cost) || 0;
  // Остаток себестоимости — единственная часть, на которую действует markup.
  const rest = cost - materials - equipment;
  if (!(rest > 0)) {
    return {
      ok: false,
      error: 'наценку не из чего считать: цена состоит только из материалов и '
        + 'оборудования, а на них общая наценка не применяется'
    };
  }
  const fixed = materials * (Number(par.material_markup) || 1) + equipment;
  const need = (Number(target) - fixed) / rest;
  if (!(need > 0)) {
    return {
      ok: false,
      error: 'целевая цена ниже стоимости материалов и оборудования — '
        + 'такая цена убыточна, наценку не подобрать'
    };
  }
  // 9 знаков: цена состоит из миллионов рублей, поэтому шаг наценки 1e-9
  // даёт доли копейки. Округлять грубее нельзя — на 4 знаках скидка «10 %»
  // уходила на 144 ₽ от цели, и сверка цели давала ложный отказ.
  return { ok: true, markup: Math.round(need * 1e9) / 1e9 };
}

/**
 * Привести черновик к движковой форме `asgard_v1`.
 *
 * ── Зачем (дефект-риск, который нельзя пропустить) ───────────────────────
 * `tkp_quick_sessions.estimate_draft` живёт в ДВУХ формах: собранная движком
 * `asgard_v1` (есть `params` и `rows`) и легаси-черновик Quick, где деньги
 * лежат в `ai_meta.totals`. Если скормить легаси-объект прямо в
 * `recalcAsgardSmeta`, движок не найдёт ни `rows`, ни `params` → построит
 * скелет на дефолтах и вернёт себестоимость около нуля. Для правки финансов
 * это означало бы «маржа 30 %, цена 0 ₽» — молча испорченная смета.
 *
 * Поэтому повторяем ровно развилку из `mimir-tkp-quick._xlsxFromEstimateDraft`:
 * своя смета → пересчёт; чужая форма → `composeFromRecomputed`.
 *
 * @param {object} draft — то, что лежит в сессии
 * @returns {object} смета в форме asgard_v1
 */
function asgardV1FromDraft(draft) {
  const asgardSmeta = require('./asgard-smeta');
  const d = (draft && typeof draft === 'object') ? draft : {};
  if (d.template === 'asgard_v1' && Array.isArray(d.rows) && d.rows.length) {
    return asgardSmeta.recalcAsgardSmeta(d);
  }
  const aiMeta = (d.ai_meta && typeof d.ai_meta === 'object') ? d.ai_meta : null;
  const ai = { estimate: (aiMeta && aiMeta.estimate) || d };
  const recomputed = aiMeta
    ? {
      calculation: aiMeta.calculation || {},
      totals: aiMeta.totals || {},
      settings: aiMeta.settings || {}
    }
    : {
      calculation: d.calculation || {},
      totals: d.totals || {},
      settings: d.settings || {}
    };
  const composed = asgardSmeta.composeFromRecomputed(ai, recomputed);
  // `composeFromRecomputed` строит НОВЫЙ объект и не переносит `ai_meta`,
  // где живут резюме и рекомендации анализа. Без переноса отчёт вышел бы
  // без анализа: генератор пошёл бы в AI за резюме или поставил шаблон.
  // Мету карточки (тема, заказчик) переносим по той же причине.
  if (aiMeta) composed.ai_meta = aiMeta;
  if (d.meta && typeof d.meta === 'object') {
    composed.meta = Object.assign({}, composed.meta || {}, d.meta);
  }
  return composed;
}

/**
 * Карточка, к которой относится сессия: вид, id, заказчик, объект, тема.
 *
 * Нужна и Excel, и отчёту: файл обязан лечь в карточку (`manual_documents`),
 * иначе РП его не найдёт — он ищет документы в карточке, а не в чате.
 *
 * @returns {Promise<{ok:true, entityKind:string, entityId:number, project:object,
 *                    customer:object}|{ok:false, error:string}>}
 */
async function cardForSession(db, sess) {
  const tenderId = Number(sess.tender_id) || 0;
  const preId = Number(sess.pre_tender_id) || 0;
  const workId = Number(sess.parent_work_id) || 0;

  if (tenderId) {
    const card = await tenderCardFor(db, tenderId);
    if (!card.ok) return { ok: false, error: card.error };
    const t = card.tender;
    return {
      ok: true,
      entityKind: 'tender',
      entityId: tenderId,
      project: {
        subject: firstOf(t.tender_title) || 'Просчёт тендера #' + tenderId,
        object: firstOf(t.customer_address) || '',
        deadline: ''
      },
      customer: {
        name: firstOf(t.customer_name) || 'заказчик',
        inn: firstOf(t.customer_inn) || '',
        address: firstOf(t.customer_address) || '',
        contact_person: firstOf(t.contact_person) || ''
      }
    };
  }

  if (preId) {
    const have = await tableColumns(db, 'pre_tender_requests');
    if (!have.size) return { ok: false, error: 'таблицы pre_tender_requests нет в этой базе' };
    const pick = (cols, alias, type) => {
      const hit = cols.find((c) => have.has(c));
      return hit ? (hit + ' AS ' + alias) : 'NULL::' + (type || 'text') + ' AS ' + alias;
    };
    const sel = [
      'id',
      pick(['customer_name'], 'customer_name'),
      pick(['customer_inn'], 'customer_inn'),
      pick(['work_description', 'description'], 'work_description'),
      pick(['work_location', 'object_address'], 'work_location'),
      pick(['work_deadline'], 'work_deadline')
    ].join(', ');
    const r = await db.query(`SELECT ${sel} FROM pre_tender_requests WHERE id = $1 LIMIT 1`, [preId]);
    const row = r.rows[0];
    if (!row) return { ok: false, error: 'заявки #' + preId + ' нет' };
    return {
      ok: true,
      entityKind: 'pre_tender',
      entityId: preId,
      project: {
        subject: firstOf(row.work_description) || 'Просчёт заявки #' + preId,
        object: firstOf(row.work_location) || '',
        deadline: d(row.work_deadline) === '—' ? '' : d(row.work_deadline)
      },
      customer: {
        name: firstOf(row.customer_name) || 'заказчик',
        inn: firstOf(row.customer_inn) || '',
        address: ''
      }
    };
  }

  if (workId) {
    const r = await db.query(
      `SELECT id, work_title, object_name, object_address, customer_name, customer_inn
         FROM works WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
      [workId]
    );
    const w = r.rows[0];
    if (!w) return { ok: false, error: 'работы #' + workId + ' нет' };
    return {
      ok: true,
      entityKind: 'work',
      entityId: workId,
      project: {
        subject: firstOf(w.work_title) || 'Работа #' + workId,
        object: firstOf(w.object_name, w.object_address) || '',
        deadline: ''
      },
      customer: {
        name: firstOf(w.customer_name) || 'заказчик',
        inn: firstOf(w.customer_inn) || '',
        address: firstOf(w.object_address) || ''
      }
    };
  }

  return {
    ok: false,
    error: 'сессия не привязана к карточке (нет тендера, заявки или работы) — '
      + 'файлу некуда лечь; откройте просчёт из карточки'
  };
}

/**
 * Сохранить артефакт в карточку тем же путём, что остальные генераторы.
 *
 * `saveDocumentsForEntity` кладёт файл в `uploads/<kind>_docs/<id>/` и
 * дописывает запись в JSONB карточки. Свой путь к файлам здесь запрещён:
 * иначе документ окажется в каталоге, который UI не читает.
 *
 * @returns {Promise<{ok:true, entry:object, url:string}|{ok:false, error:string}>}
 */
/**
 * Создать сессию разбора для заявки или тендера, если её нет.
 *
 * ── Зачем ────────────────────────────────────────────────────────────────
 * Инструмента создания сессии не было вовсе. Из переписки (msg 2703, 2708):
 * РП трижды просил «создай ТКП», получал «по заявке #1030 нет сессии
 * разбора — сначала создайте её в карточке». Тупик: инструмента не было.
 *
 * ── Чем создаём ──────────────────────────────────────────────────────────
 * Прямой INSERT в `tkp_quick_sessions` с тем же набором полей, что у
 * карточки. Своего пути не изобретаем: `stage_state` стартует пустым и
 * дальше наполняется тем же `stage`-сервисом, что и из модалки.
 *
 * @param {object} db
 * @param {object} user
 * @param {{tenderId?:number, preTenderId?:number, subject?:string}} p
 * @returns {Promise<{ok:boolean, session_uid?:string, created?:boolean, error?:string}>}
 */
async function ensureAnalysisSession(db, user, p) {
  const tenderId = Number(p && p.tenderId) || 0;
  const preId = Number(p && p.preTenderId) || 0;
  if (!tenderId && !preId) {
    return { ok: false, error: 'нужен tender_id или pre_tender_id' };
  }

  // 1. Ещё раз проверяем: между вызовами мог создать другой процесс.
  //    ── Своя сессия приоритетнее чужой (дефект 04.12.2026) ─────────────
  //    Раньше брали `ORDER BY id DESC LIMIT 1` без фильтра автора: по
  //    тендеру бывает несколько сессий, и привлечённый РП попадал в чужую.
  //    Теперь сначала своя, и только потом общая по объекту.
  const userId = Number(user && user.id) || 0;
  try {
    const again = await db.query(
      tenderId
        ? `SELECT session_uid FROM tkp_quick_sessions WHERE tender_id = $1
            ORDER BY (author_id = $2) DESC, id DESC LIMIT 1`
        : `SELECT session_uid FROM tkp_quick_sessions WHERE pre_tender_id = $1
            ORDER BY (author_id = $2) DESC, id DESC LIMIT 1`,
      [tenderId || preId, userId]);
    if (again.rows[0]) {
      return { ok: true, session_uid: String(again.rows[0].session_uid), created: false };
    }
  } catch (_) { /* таблицы нет — упадём ниже честно */ }

  // 2. Предмет и заказчик: из тендера или заявки, чтобы сессия не была безымянной.
  let subject = String((p && p.subject) || '').trim();
  let customerName = '';
  let customerInn = '';
  try {
    if (tenderId) {
      const t = (await db.query(
        `SELECT tender_title, customer_name, customer_inn FROM tenders WHERE id = $1`, [tenderId])).rows[0];
      if (t) {
        subject = subject || String(t.tender_title || '').trim();
        customerName = String(t.customer_name || '');
        customerInn = String(t.customer_inn || '');
      }
    } else {
      const r = (await db.query(
        `SELECT title, customer_name, customer_inn FROM pre_tender_requests WHERE id = $1`, [preId])).rows[0];
      if (r) {
        subject = subject || String(r.title || '').trim();
        customerName = String(r.customer_name || '');
        customerInn = String(r.customer_inn || '');
      }
    }
  } catch (_) { /* не критично: создадим с тем, что есть */ }

  if (!subject) subject = tenderId ? 'Тендер #' + tenderId : 'Заявка #' + preId;

  // ── Реальная схема (проверено 01.12.2026) ────────────────────────────
  // У `tkp_quick_sessions` НЕТ колонок `title` и `created_by`: обязательные
  // без дефолта только `session_uid` и `author_id`. Название объекта лежит
  // не в сессии, а в тендере/заявке.
  //
  // `stage` ограничен CHECK: intake | read | clarify | dv | tech | decision
  // | calc_plan | calc_smeta | done | nogo. Значения 'analysis' там НЕТ —
  // первая версия падала с «violates check constraint». Новая сессия
  // начинается с `intake`: это «приняли, ещё не читали».
  const uid = require('crypto').randomUUID();
  try {
    await db.query(
      `INSERT INTO tkp_quick_sessions
         (session_uid, tender_id, pre_tender_id, author_id, customer_name,
          purpose, status, stage, stage_state, stage_version, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,'kanban','draft','intake','{}'::jsonb,1,NOW(),NOW())`,
      [uid, tenderId || null, preId || null, Number(user && user.id) || null,
        customerName || null]);
  } catch (e) {
    return { ok: false, error: String(e && e.message).slice(0, 160) };
  }
  return { ok: true, session_uid: uid, created: true, subject };
}

/**
 * Свободное ТКП: без тендера и без заявки.
 *
 * ── Зачем отдельная функция ───────────────────────────────────────────────
 * `make_tkp` для тендера и заявки идёт своим путём (права, суммы из сметы).
 * Здесь источника данных нет вовсе: заказчик, позиции и суммы приходят из
 * обсуждения в чате. Считать нечего — берём ровно то, что РП согласовал.
 *
 * ── Почему через роут, а не своим INSERT ──────────────────────────────────
 * `src/routes/tkp.js` уже умеет `link_type='standalone'` (228-231) и
 * содержит то, что нельзя продублировать без расхождений: проверку мусора в
 * клиентском документе (`client-doc-lint`), антидубль, генерацию PDF на
 * бланке `full-kp-nika-tpl.docx`, привязку файлов. Копия разошлась бы с
 * карточкой при первой правке — ровно этот урок уже был с отправкой письма.
 *
 * @param {object} db
 * @param {object} user
 * @param {object} a — subject, customer_name, customer_inn, items, total_sum,
 *                     final_sum, mode, deadline, payment_terms
 */
async function makeStandaloneTkp(db, user, a) {
  const subject = String(a.subject || '').trim();
  if (!subject) {
    // Без предмета ТКП бессмысленно, а придумывать за РП нельзя.
    return 'не удалось: нужен subject — предмет ТКП. Спроси у РП, что за работа '
      + 'и для какого заказчика, и назови это одной строкой.';
  }

  // Позиции: либо массив строк/объектов от модели, либо одна сводная строка.
  let items = a.items;
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch (_) { items = null; }
  }
  if (!Array.isArray(items) || !items.length) {
    const total = Number(a.total_sum) || 0;
    if (!total) {
      return 'не удалось: нужны позиции (items) или сумма (total_sum) — '
        + 'в ТКП нечего показать заказчику';
    }
    items = [{ name: subject, qty: 1, unit: 'раб.', price: total, sum: total }];
  }

  const sumOf = (list) => list.reduce((s, it) => {
    if (!it || typeof it !== 'object') return s;
    const q = Number(it.qty != null ? it.qty : it.quantity) || 0;
    const p = Number(it.price != null ? it.price : it.unit_price) || 0;
    const v = Number(it.sum != null ? it.sum : it.total);
    return s + (Number.isFinite(v) && v ? v : q * p);
  }, 0);

  const subtotal = Number(a.total_sum) || sumOf(items);
  const withVat = Number(a.final_sum) || Math.round(subtotal * 1.2 * 100) / 100;

  const payload = {
    subject: subject.slice(0, 500),
    customer_name: String(a.customer_name || '').trim() || null,
    customer_inn: String(a.customer_inn || '').replace(/\D/g, '') || null,
    work_description: String(a.work_description || a.description || subject).slice(0, 4000),
    items,
    total_sum: subtotal,
    final_sum: withVat,
    kp_variant: String(a.mode || '').toLowerCase() === 'short' ? 'classic' : 'full',
    link_type: 'standalone',
    deadline: a.deadline || null,
    validity_days: Number(a.validity_days) || null,
    payment_terms: a.payment_terms || null,
    source: 'mimir_quick',
    purpose_reason: String(a.purpose_reason || '').slice(0, 500) || null,
  };

  // Тот же роут, что кнопка «Создать ТКП». Bearer — от имени пользователя,
  // иначе RBAC и авторство разойдутся с ручным созданием.
  const server = (a.__fastify) || (db && db.__fastify) || null;
  if (!server || typeof server.inject !== 'function') {
    return 'не удалось: создание ТКП недоступно — сервер не передан в инструмент';
  }

  let resp;
  try {
    resp = await server.inject({
      method: 'POST',
      url: '/api/tkp',
      payload,
      headers: { authorization: 'Bearer ' + (a.__token || '') },
    });
  } catch (e) {
    return 'не удалось: ТКП не создан — ' + String(e && e.message).slice(0, 160);
  }

  let body = {};
  try { body = JSON.parse(resp.body || '{}'); } catch (_) { body = {}; }
  if (resp.statusCode >= 400) {
    return 'не удалось: ТКП не создан — '
      + String(body.error || ('HTTP ' + resp.statusCode)).slice(0, 200);
  }

  const id = Number((body.item && body.item.id) || body.id || body.tkp_id) || 0;
  if (!id) return 'не удалось: ТКП создан без id — проверьте реестр ТКП';

  // Файлы: PDF и Word на бланке. Их отдаёт тот же роут рендера, что карточка.
  return JSON.stringify({
    ok: true,
    tkp_id: id,
    link_type: 'standalone',
    subject: payload.subject,
    total_sum: subtotal,
    final_sum: withVat,
    preview_url: '/api/tkp/' + id + '/pdf',
    word_url: '/api/tkp/' + id + '/docx',
    mode: String(a.mode || 'full').toLowerCase() === 'short' ? 'short' : 'full',
    message: 'ТКП создано в реестре (без привязки к тендеру). '
      + 'Word с подписью и печатью и PDF — в карточке ниже.',
  });
}

/**
 * Отфильтровать строки отчёта по области видимости РП.
 *
 * ── Зачем ────────────────────────────────────────────────────────────────
 * `make_report_any` раньше отказывал всем, кроме руководства. Но оба
 * активных пользователя — РП, и отчёт по СВОИМ объектам им нужен.
 *
 * ── Почему не доверяем модели ────────────────────────────────────────────
 * Строки собирает модель через `query_data`, и она могла подмешать чужое
 * (промпт — не граница безопасности). Поэтому проверяем КАЖДУЮ строку по
 * фактическому владению: карточки канбана (`personal_kanban_cards`),
 * `pm_id`/`responsible_pm_id` в тендерах, `calculator_user_id`.
 *
 * ── Что делаем с чужими ──────────────────────────────────────────────────
 * Не падаем: выкидываем и сообщаем, сколько убрали. Пустой результат —
 * отдельный честный отказ, а не пустой файл.
 *
 * @returns {Promise<{ok:boolean, rows:Array, removed:number, error?:string}>}
 */
async function scopeReportRows(db, user, rows, columns) {
  if (!Array.isArray(rows) || !rows.length) {
    return { ok: true, rows: Array.isArray(rows) ? rows : [], removed: 0 };
  }
  // Ключи колонок: по ним сопоставляем строки-массивы (см. ниже).
  const colKeys = (Array.isArray(columns) ? columns : [])
    .map((c) => String((c && (c.key || c.label)) || (typeof c === 'string' ? c : '')).trim());
  // ── Роль с полным доступом (01.12.2026) ───────────────────────────────
  // ДЕФЕКТ: функция не смотрела на роль вообще и для ADMIN/директора всё
  // равно гоняла строки через pmScope. Директор просил «сколько потратили
  // на инструменты за год» — а его же строки вырезались как чужие, потому
  // что у него нет карточек канбана и pm_id в работах.
  // `seesAllObjects` — единственный источник истины о полном доступе.
  if (seesAllObjects(user)) {
    return { ok: true, rows, removed: 0 };
  }
  const uid = Number(user && user.id) || 0;
  if (!uid) return { ok: false, error: 'нельзя определить пользователя' };

  const schema = require('./mimir-schema');
  let scope;
  try {
    scope = await schema.pmScope(db, uid);
  } catch (_) {
    // Не смогли выяснить область — не отдаём ничего. Fail-closed: лучше
    // пустой отчёт, чем чужие данные.
    return { ok: false, error: 'область видимости не определена' };
  }
  if (!scope || scope.kind === 'full') {
    return { ok: true, rows, removed: 0 };
  }
  const allowed = scope.allowed instanceof Set ? scope.allowed : new Set();
  if (!allowed.size) {
    return { ok: true, rows: [], removed: rows.length };
  }

  // ── Принадлежность строки (01.12.2026) ────────────────────────────────
  // ДЕФЕКТ: строки отчёта по расходам отбрасывались ВСЕ. Модель приносила
  // строки `work_expenses` с их собственным `id` (5545) и без `work_id` —
  // ни одно условие не совпадало, и РП получал «в ваших объектах нет строк
  // под этот отчёт», хотя права и данные в порядке.
  //
  // Правило: строка принадлежит пользователю, если её ОБЪЕКТ в области
  // видимости. Объект ищем по всем полям, которые модель реально кладёт:
  //   tender_id / id_tender / work_id / id_work / pre_tender_id / id_pre_tender
  // плюс человекочитаемые коды (номер реестра, шифр работы), если модель их
  // передала — по ним разрешение считается запросом к базе.
  const keep = [];
  let removed = 0;
  const pending = [];       // строки без id — проверим кодами одним заходом
  const codeIndex = new Map(); // код → 'works:<id>' | 'tenders:<id>'

  const firstNum = (o, keys) => {
    for (const k of keys) {
      const n = Number(o[k]);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return 0;
  };
  const ownByObject = (table, id) => !!id && allowed.has(table + ':' + id);

  for (const r of rows) {
    // ── Строка-массив (01.12.2026) ──────────────────────────────────────
    // ДЕФЕКТ, найденный живой проверкой на проде: модель кладёт строки
    // МАССИВАМИ в порядке колонок (`["01.04", "материалы", 10000]`) — так
    // требует описание `rows` у make_report_any. У массива нет свойств
    // `work_id` / `tender_id`, поэтому КАЖДАЯ своя строка вырезалась как
    // чужая, и РП получал «в ваших объектах нет строк».
    //
    // Сопоставляем по колонкам: если в columns есть `work_id` / `tender_id`,
    // берём значение из той же позиции строки.
    if (Array.isArray(r)) {
      const idx = (names) => {
        for (const n of names) {
          const i = colKeys.indexOf(String(n));
          if (i >= 0 && r[i] != null) {
            const v = Number(r[i]);
            if (Number.isFinite(v) && v > 0) return v;
          }
        }
        return 0;
      };
      const at = idx(['work_id']);
      const tt = idx(['tender_id']);
      const pt = idx(['pre_tender_id']);
      const ownArr = ownByObject('works', at) || ownByObject('tenders', tt)
        || ownByObject('pre_tender_requests', pt);
      if (ownArr) keep.push(r); else removed += 1;
      continue;
    }
    if (!r || typeof r !== 'object') { keep.push(r); continue; }

    const tid = firstNum(r, ['tender_id', 'id_tender', 'tenderId']);
    const wid = firstNum(r, ['work_id', 'id_work', 'workId']);
    const pid = firstNum(r, ['pre_tender_id', 'id_pre_tender', 'preTenderId']);

    // 1. Прямой объект в строке — самый надёжный случай.
    let own = ownByObject('tenders', tid)
      || ownByObject('works', wid)
      || ownByObject('pre_tender_requests', pid);

    // 2. Свой `id` строки: раньше считался объектом, но это верно только для
    //    отчётов, где строки — сами тендеры/работы/заявки. Для расходов `id`
    //    — это id расхода, поэтому проверка оставлена как дополнительная.
    if (!own) {
      const cid = firstNum(r, ['id']);
      own = ownByObject('tenders', cid) || ownByObject('works', cid)
        || ownByObject('pre_tender_requests', cid);
    }

    // 3. Коды: номер реестра тендера и шифр работы. Проверяем пачкой ниже.
    if (!own) {
      const code = String(r.work_code || r.tender_registry_no || r.registry_no || '').trim();
      if (code) { pending.push({ row: r, code }); continue; }
    }

    if (own) keep.push(r);
    else removed += 1;
  }

  // Разрешение по кодам — ОДНИМ запросом, только для строк без id-объекта.
  // Это не ослабление: код ищется в базе, и пара «код → объект» должна быть
  // в области видимости пользователя.
  //
  // ВАЖНО (01.12.2026): колонка шифра работы называется `work_number`, а не
  // `work_code`. С неверным именем запрос падал, `catch` глотал ошибку, и
  // строки по шифру молча вырезались — то есть фикс не работал. Названия
  // колонок проверены по information_schema на проде.
  if (pending.length) {
    const codes = [...new Set(pending.map((p) => p.code))].slice(0, 200);
    let found = [];
    // Ошибку схемы НЕ глотаем молча (01.12.2026): неверное имя колонки
    // раньше уходило в catch, разрешение по шифру тихо не работало, и
    // строки РП вырезались — ровно тот дефект, который искали.
    let schemaError = null;
    try {
      const r1 = await db.query(
        `SELECT 'works' AS kind, id::text AS id, work_number AS code
           FROM works WHERE work_number = ANY($1::text[])`, [codes]);
      found = found.concat(r1.rows || []);
    } catch (e) {
      schemaError = e;
    }
    if (!schemaError) {
      try {
        const r2 = await db.query(
          `SELECT 'tenders' AS kind, id::text AS id, registry_no AS code
             FROM tenders WHERE registry_no = ANY($1::text[])`, [codes]);
        found = found.concat(r2.rows || []);
      } catch (_) { /* у тендеров колонки может не быть на старом контуре */ }
    }
    // Если схема не та — честно сообщаем наверх, а не режем строки молча.
    if (schemaError && String(schemaError.code || '') === '42703') {
      return {
        ok: false,
        error: 'схема отчёта не совпала с базой: ' + String(schemaError.message).slice(0, 120)
      };
    }
    for (const row of found) {
      const key = row.kind + ':' + Number(row.id);
      if (allowed.has(key)) codeIndex.set(String(row.code), key);
    }
  }
  for (const p of pending) {
    if (codeIndex.has(p.code)) keep.push(p.row);
    else removed += 1;
  }

  return { ok: true, rows: keep, removed };
}

/**
 * Письмо ОБС по шаблону сотрудника или с нуля (этап 19б, 01.12.2026).
 *
 * ── Чем отличается от письма к счёту ─────────────────────────────────────
 * К счёту: сумма, НДС и перечень берутся из счёта, проверяется лимит по
 * договору субподряда. Здесь источника нет — текст даёт сотрудник, а бланк,
 * подпись и печать те же.
 *
 * ── Почему через `correspondence`, а не своим INSERT ─────────────────────
 * Исходящий номер, привязка к контрагенту и запись в реестр живут в
 * `send_letter`. Дублировать нумерацию нельзя: два счётчика разойдутся, и
 * письма получат одинаковые номера — этот дефект уже был с ОБС.
 *
 * @param {object} db
 * @param {object} user
 * @param {object} a — template_text | template, fields, subject, body,
 *                     counterparty, to_email, letter_date
 * @param {'template'|'free'} mode
 */
async function makeObsLetterByTemplate(db, user, a, mode) {
  // 1. Текст: либо шаблон с подстановкой, либо готовое тело.
  let body = String(a.body || a.text || '').trim();
  const tpl = String(a.template_text || a.template || '').trim();
  const fields = (a.fields && typeof a.fields === 'object') ? a.fields : {};

  if (mode === 'template' && tpl) {
    // Подстановка по плейсхолдерам вида {{поле}} и [поле] — так сотрудники
    // обычно и присылают образец. Незаполненное оставляем как есть: лучше
    // видимый пропуск, чем молча вычеркнутый абзац.
    body = tpl.replace(/\{\{\s*([^}]+?)\s*\}\}|\[\s*([^\]?]+?)\s*\]/g, (m, p1, p2) => {
      const key = String(p1 || p2 || '').trim().toLowerCase();
      const hit = Object.keys(fields).find((k) => String(k).toLowerCase() === key);
      return hit ? String(fields[hit]) : m;
    });
  }

  if (!body) {
    return mode === 'template'
      ? 'не удалось: нужен template_text — образец письма от сотрудника, '
        + 'и при желании fields для подстановки'
      : 'не удалось: нужен body — текст письма. Спроси у РП, что должно быть '
        + 'в письме: основание, сумма, период, кому';
  }

  const subject = String(a.subject || '').trim()
    || 'Письмо ОБС' + (fields['контрагент'] ? ' — ' + fields['контрагент'] : '');
  const toEmail = String(a.to_email || '').trim();
  const toName = String(a.counterparty || a.to_name || '').trim();

  if (!toEmail && !toName && !Number(a.tender_id) && !Number(a.pre_tender_id)) {
    return 'не удалось: не указан адресат — нужен to_email, counterparty '
      + '(название контрагента) либо tender_id/pre_tender_id';
  }

  // 2. Бланк, подпись и печать — тот же путь, что у обычного письма.
  //    `send_letter` умеет вид `obs_payment` из справочника, поэтому зовём
  //    его, а не собираем docx сами.
  const sendArgs = {
    kind: 'obs_payment',
    subject,
    body,
    to_email: toEmail || undefined,
    to_name: toName || undefined,
    to_name_hint: toName || undefined,
    tender_id: Number(a.tender_id) || undefined,
    pre_tender_id: Number(a.pre_tender_id) || undefined,
    signature_on: a.signature_on !== false,
    stamp_on: a.stamp_on !== false,
    __fastify: a.__fastify,
    __token: a.__token,
  };

  const res = await HANDLERS.send_letter(db, user, sendArgs);
  let parsed = null;
  try { parsed = JSON.parse(String(res)); } catch (_) { parsed = null; }

  if (!parsed || !parsed.ok) {
    // Возвращаем причину как есть: «номер не выдан» — тоже полезный факт.
    return String(res);
  }

  return JSON.stringify({
    ok: true,
    mode,
    letter_id: parsed.letter_id,
    number: parsed.number,
    subject,
    preview_url: parsed.preview_url,
    word_url: parsed.word_url,
    sent: parsed.sent === true,
    message: 'Письмо ОБС ' + (mode === 'template' ? 'по образцу ' : '')
      + 'создано' + (parsed.number ? ', исх. № ' + parsed.number : '')
      + '. Word и PDF — в карточке ниже.',
  });
}

/**
 * Нормализовать отказ инструмента: добавить код, если его нет.
 *
 * ── Честно о том, что здесь происходит ───────────────────────────────────
 * Это НЕ «догадка по тексту», а двухуровневая схема:
 *
 *   1. ТОЧНО. Если причина пришла из исключения (`e.message`), код известен
 *      по типу ошибки драйвера/системы — DB_SCHEMA, FILE_IO, PROVIDER и так
 *      далее. Так работает `fromError` в executeTool и 62 места в
 *      инструментах, где текст собран из `e.message`.
 *
 *   2. ПО ФОРМУЛИРОВКЕ. Остальные отказы — это НАМЕРЕННЫЕ проверки вида
 *      «нужен session_uid». Их причина известна автору кода, но не записана
 *      машинно. Здесь ставится код по устойчивой формулировке.
 *
 * Замер на реальном корпусе (462 строки отказа, 258 форм):
 *   точный путь — 100% там, где причина из исключения;
 *   по формулировке — опознаётся 57%, остальное INTERNAL.
 *
 * INTERNAL честно означает «причина в тексте, код не определён» — это не
 * молчаливая подмена. Чтобы довести до 100%, нужно ставить код в самих
 * местах отказа; это делается постепенно, а не одной правкой 462 строк.
 *
 * @param {string} s — сырой ответ обработчика
 * @returns {string}
 */
function normalizeToolOutput(s) {
  const v = String(s || '');
  if (!v) return v;
  // Результат — не ошибка
  if (v.charAt(0) === '{' || v.charAt(0) === '[') return v;
  // Код уже есть — но префикс мог задвоиться из-за `fail()` внутри
  // инструмента. Проверяем, нет ли ПОСЛЕ кода ещё одного «не удалось:».
  if (/\[[A-Z_]+\]\s*:/.test(v.slice(0, 60))) {
    const dup = v.match(/^((?:не удалось|не найдено|нельзя)\s*\[[A-Z_]+\]:\s*)((?:не удалось|не найдено|нельзя)\s*:\s*)/i);
    if (dup) {
      return v.replace(/^((?:не удалось|не найдено|нельзя)\s*\[[A-Z_]+\]:\s*)(?:не удалось|не найдено|нельзя)\s*:\s*/i, '$1');
    }
    return v;
  }
  // «не требуется» — факт, не отказ
  if (/^не требуется\s*:/i.test(v)) return v;
  // Не отказ вовсе (содержательный текст)
  //
  // ВАЖНО: `\b` в JS НЕ работает на кириллице — `/^не найдено\b/i.test(…)`
  // даёт false. Именно из-за этого нормализация молча пропускала половину
  // отказов: строка «не найдено: товара #999 нет» не считалась отказом и
  // уходила РП без кода. Границу слова проверяем lookahead'ом по не-букве —
  // тот же приём, что в doc-classifier и mimir-chat.
  if (!/^(не удалось|не найдено|нельзя|отказано|запрещено|ошибка)(?![а-яё])/i.test(v)) return v;

  // ── Убираем префикс, в том числе вложенный ──────────────────────────
  // `fail()` уже собрал строку с префиксом — второй префикс дал бы
  // «не удалось [NO_ARG]: не удалось: нужен запрос». Снимаем ВСЕ вложенные.
  let body = v;
  for (let i = 0; i < 3; i += 1) {
    // Снимаем и код, если он был в префиксе: `не удалось [NO_ARG]: …`.
    const next = body
      .replace(/^(не удалось|не найдено|нельзя|отказано|запрещено|ошибка)(\s*\[[A-Z_]+\])?\s*:\s*/i, '');
    if (next === body) break;
    body = next;
  }
  body = body.trim();

  const code = codeByWording(v + ' ' + body);
  const head = /^не найдено/i.test(v) ? 'не найдено' : (/^нельзя|^запрещено|^отказано/i.test(v) ? 'нельзя' : 'не удалось');
  return head + ' [' + code + ']: ' + body + ' | ' + hintForCode(code);
}

/** Код по тексту причины: формулировки устойчивы, их и разбираем. */
function codeByWording(s) {
  const t = String(s).toLowerCase();

  // ── Порядок важен: сначала более специфичные признаки ────────────────
  // Права — раньше «нужен», иначе «нужен доступ» уйдёт в NO_ARG.
  if (/нет доступа|не тво[йя]|принадлежит|только назначенный|не определён пользовател|не определен пользовател|нет прав|запрещ/i.test(t)) return 'NO_ACCESS';

  // ── Нет данных — ДО «нужен» (дефект 05.12.2026) ────────────────────────
  // «не заполнен профиль компании» — это не ошибка аргумента: инструмент
  // исправен, данных нет. Раньше уходило в NO_ARG и давало подсказку
  // «это дефект инструмента» — РП шёл к разработчику вместо настроек.
  // Порядок важен: NO_ARG ниже перехватил бы это первым.
  if (/не заполнен профил|профил[ья] компании пуст|company_profile|нет данных для|справочник пуст/i.test(t)) return 'NO_DATA';

  // Аргументы: «нужен/укажи/не указан», плюс валидация значений.
  if (/нужен|нужна|нужно|укажи|не указан|не передан|передай|missing|пустой — нечего|нечего менять|неизвестн\w* пол|должно быть|должен быть|должна быть|не является числом|должно быть числом|обязательн/i.test(t)) return 'NO_ARG';

  // Шаблон и конвертация — до общего «файл».
  if (/шаблон|template|чек-лист не собран|плейсхолдер/i.test(t)) return 'TEMPLATE';
  if (/не собран|не собрана|не собралось|конверт|libreoffice|pdf не |excel не |docx не |рендер|нормализован/i.test(t)) return 'CONVERTER';

  // База: сначала схема (имена), потом общий запрос.
  if (/колонк|таблиц|схем|relation|column|миграци/i.test(t)) return 'DB_SCHEMA';
  if (/ошибка бд|ошибка запроса|sql|query|constraint|constraint/i.test(t)) return 'DB_QUERY';

  // Провайдер — до «не найден»: «модель не ответила» это не NOT_FOUND.
  if (/провайдер|routerai|модель не|api |таймаут|не ответил|timeout|повторите запрос/i.test(t)) return 'PROVIDER';

  // Лимит.
  if (/лимит|превыш|больше допустим|больше лимита|max |осталось \d/i.test(t)) return 'LIMIT';

  // Конфликт состояния.
  // ── «не применено» — тоже конфликт, а не файл (CERT5-3, 05.12.2026) ───
  // Отказ отката и денежной правки формулируется «откат не применён» /
  // «правка денег не применена»; слово «применён» не попадало ни в одно
  // правило, и текст уходил в FILE_IO (там есть «запис»). РП видел
  // «проверь права на uploads/» вместо штатного «карточку изменили».
  if (/версия|уже есть|уже существует|дубл|устарел|conflict|занят|не позволяет|нельзя.*этап|не применён|не применена|не применено|другой вкладк|одновременн/i.test(t)) return 'CONFLICT';

  // Не найдено.
  if (/не найден|не найдено|нет в базе|отсутству|не существует|нет такой|сессии .* нет|не найдена/i.test(t)) return 'NOT_FOUND';

  // Файлы и диск.
  if (/файл|каталог|запис|прочит|eacces|enoent|enospc|диск|сохран/i.test(t)) return 'FILE_IO';

  // Неверное значение по смыслу.
  if (/неверн|некоррект|ожидает|не поддерживается такой/i.test(t)) return 'BAD_ARG';

  return 'INTERNAL';
}

/**
 * Приложить файл из песочницы агента к карточке и отдать его в чат.
 *
 * ── Зачем отдельная функция ──────────────────────────────────────────────
 * `write_agent_file` и `edit_agent_file` работают в песочнице и НЕ знают про
 * карточку. Раньше они отвечали «Приложить к карточке: attach_agent_file(…)» —
 * то есть инструкцией самой себе. Модель второго вызова не делала, РП файла
 * не видел (Денис Картунов, тендер 2215, 14:18: «Файл создан… Приложить к
 * карточке: attach_agent_file(…)» — и ничего в чат).
 *
 * Теперь оба инструмента зовут эту функцию: если объект известен из
 * контекста, файл ложится в карточку сразу и приходит артефактом.
 *
 * @param {object} db
 * @param {object} user
 * @param {object} args — tender_id / pre_tender_id из контекста
 * @param {string} res — сырой ответ writeAgentFile/editAgentFile
 * @returns {Promise<string>} JSON с url либо исходный ответ
 */
async function attachChangedAgentFile(db, user, args, res) {
  let parsed = null;
  try { parsed = JSON.parse(String(res)); } catch (_) { parsed = null; }
  if (!parsed || !parsed.ok || !parsed.path) return res;
  const pathx0 = require('path');

  const ref = refOf(args);
  // ── Файл отдаётся в чат ВСЕГДА (02.12.2026, провал 1) ──────────────────
  // ДЕФЕКТ: артефакт собирался только при наличии `tender_id`/`pre_tender_id`.
  // Без объекта возвращался текст «скажи, к какому объекту» — и модель на
  // просьбу «пришли сюда в чат» отвечала, что не умеет. Заказчик уточнил:
  // объект НЕ обязателен («отчёт за год по всем объектам»).
  //
  // Два действия разделены:
  //   • файл в ленте — всегда (роут /agent-file отдаёт только владельцу);
  //   • привязка к карточке — только если объект известен, и это бонус.
  //
  // У `agent_files/` нет статики, поэтому раньше показать файл было нечем:
  // отсюда роут, для которого нужен лишь путь внутри своей папки.
  const uid = Number(user && user.id) || 0;
  const name0 = String(parsed.path || '').replace(/\\/g, '/');
  const q = '/api/mimir-chat/agent-file?name=' + encodeURIComponent(name0);
  const ext = String(parsed.ext || pathx0.extname(name0) || '').toLowerCase();
  const MIME = {
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.pdf': 'application/pdf',
    '.csv': 'text/csv; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.zip': 'application/zip'
  };
  const mime0 = MIME[ext] || 'application/octet-stream';
  // PDF и картинки показываются в браузере (inline), остальное скачивается.
  const inline0 = /^(application\/pdf|image\/|text\/)/.test(mime0);
  const shortName = pathx0.basename(name0);
  const sizeRu = Number(parsed.size) > 0
    ? (Number(parsed.size) < 1024
      ? Number(parsed.size) + ' Б'
      : (Math.round(Number(parsed.size) / 1024 * 10) / 10) + ' КБ')
    : '';
  const chatFile = {
    url: q + (inline0 ? '&inline=1' : ''),
    download_url: q,
    mime: mime0,
    message: 'Файл создан: ' + shortName + (sizeRu ? ' (' + sizeRu + ')' : '')
      + '. Он уже в чате — можно открыть или скачать.'
  };

  // Объекта нет — файл всё равно в ленте, привязку не предлагаем.
  if (!ref.tender_id && !ref.pre_tender_id) {
    return JSON.stringify(Object.assign({}, parsed, chatFile));
  }

  const fsx = require('fs');
  try {
    // Путь резолвим тем же `safePath`, что и песочница: он не пускает наружу.
    const af = require('./agent-files');
    const safe = await af.safePath(uid, String(parsed.path), { mustExist: true });
    const src = safe && safe.ok ? safe.abs : null;
    const buf = src && fsx.existsSync(src) ? fsx.readFileSync(src) : null;
    if (!buf) return JSON.stringify(Object.assign({}, parsed, chatFile));

    const card = {
      ok: true,
      entityKind: ref.tender_id ? 'tender' : 'pre_tender',
      entityId: ref.tender_id || ref.pre_tender_id,
      project: { subject: shortName },
      customer: { name: '', inn: '', address: '' },
    };
    const saved = await saveArtifact(db, card, {
      filename: shortName,
      buffer: buf,
      mime: mime0,
      kind: 'mimir_agent_file',
    });
    if (saved.ok) {
      return JSON.stringify(Object.assign({}, parsed, chatFile, {
        // У привязанного файла есть PDF-превью — он предпочтительнее в ленте.
        url: saved.preview_url || saved.url || chatFile.url,
        download_url: saved.url || chatFile.download_url,
        preview_url: saved.preview_url,
        attached_to_card: true,
        message: 'Файл ' + (parsed.what ? 'изменён и ' : '') + 'приложен к карточке. Он уже в чате.',
      }));
    }
  } catch (e) {
    console.warn('[mimir] attach agent file: ' + (e && e.message));
  }
  // Привязка не удалась — файл всё равно в ленте, не теряем его.
  return JSON.stringify(Object.assign({}, parsed, chatFile));
}

/**
 * Правка xlsx, присланного в карточку/чат (uploads/) — на копии в рабочей
 * папке агента (27.12.2026). Оригинал в uploads/ не трогаем: возвращаем
 * новый файл через контракт write_agent_file (SSE file + привязка к карточке).
 *
 * @param {object} db
 * @param {object} user
 * @param {object} args — {path|file_path, document_id, cells?, range?+values?,
 *   cell?+replace?, sheet?, output_name?, tender_id?, pre_tender_id?}
 * @returns {Promise<string>}
 */
async function editUploadedXlsx(db, user, args) {
  const a = args || {};
  const uid = Number(user && user.id) || 0;
  if (!uid) return fail('NO_ACCESS', 'не удалось: не определён пользователь');

  // Источник: явный путь внутри uploads/ или документ карточки по document_id.
  let rel = String(a.path || a.file_path || '').trim();
  if (!rel && Number(a.document_id) > 0) {
    const r = await db.query(
      'SELECT file_path, storage_path, original_name FROM documents WHERE id = $1',
      [Number(a.document_id)]
    ).catch(() => ({ rows: [] }));
    const row = r.rows[0];
    if (!row) return fail('NOT_FOUND', 'не найдено: документа #' + a.document_id + ' нет');
    rel = String(row.file_path || row.storage_path || '').trim();
  }
  if (!rel) return fail('NO_ARG', 'не удалось: нужен path внутри uploads/ (или document_id)');

  const safe = safeUploadPath(rel, { roots: ['uploads', 'agent_files'] });
  if (!safe.ok) return fail('NO_ACCESS', 'нельзя: ' + safe.error);
  const acc = await assertFilePathAccess(db, user, safe.rel || rel);
  if (!acc.ok) return fail('NO_ACCESS', 'нельзя: ' + (acc.error || 'нет доступа к файлу'));

  const pathMod = require('path');
  const ext = pathMod.extname(safe.abs).toLowerCase();
  if (ext !== '.xlsx' && ext !== '.xlsm' && ext !== '.xls') {
    return fail('BAD_ARG', 'не удалось: правка по ячейкам поддерживается только для .xlsx (это ' + (ext || 'без расширения') + '). '
      + 'Для docx/pdf используй edit_shared_file без source=upload_path');
  }
  if (ext === '.xlsm') {
    return fail('BAD_ARG', 'нельзя: книга .xlsm содержит макросы — при правке они потеряются. Сохраните как .xlsx и повторите');
  }
  if (ext === '.xls') {
    return fail('BAD_ARG', 'нельзя: формат .xls не поддерживается — сохраните книгу как .xlsx и повторите');
  }

  // Копия в рабочую папку агента: <исходное>_правленый.xlsx.
  const af = require('./agent-files');
  const fsp = require('fs').promises;
  const baseName = pathMod.basename(safe.abs).replace(/\.xlsx$/i, '');
  const outRel = String(a.output_name || (baseName + '_правленый.xlsx')).trim()
    .replace(/[\\/:*?"<>|]+/g, '_').slice(0, 160);
  const outSafe = await af.safePath(uid, outRel.endsWith('.xlsx') ? outRel : (outRel + '.xlsx'));
  if (!outSafe.ok) return fail('BAD_ARG', 'не удалось: ' + outSafe.error);

  try {
    await af.ensureUserDir(uid);
    await fsp.mkdir(pathMod.dirname(outSafe.abs), { recursive: true });
    await fsp.copyFile(safe.abs, outSafe.abs);
  } catch (e) {
    return fail('FILE_IO', 'не удалось: копия не создана — ' + String(e && e.message || '').slice(0, 140));
  }

  const office = require('./office-edit');
  const res = await office.editXlsx(outSafe.abs, a);
  if (!res || !res.ok) {
    await fsp.rm(outSafe.abs, { force: true }).catch(() => {});
    return fail('FILE_IO', 'не удалось: ' + String((res && res.error) || 'правка не выполнена').slice(0, 300));
  }
  let st = null;
  try { st = await fsp.stat(outSafe.abs); } catch (_) { st = null; }
  if (!st || !st.size) return fail('FILE_IO', 'не удалось: после правки файл пуст или пропал');

  const payload = JSON.stringify({
    ok: true,
    path: outSafe.rel || outRel,
    file: pathMod.basename(outSafe.abs),
    kind: 'xlsx',
    ext: '.xlsx',
    size: st.size,
    count: res.count,
    what: res.what,
    changed: res.changed || [],
    backup: res.backup || null,
    sheets: res.sheets || [],
    source_path: String(safe.rel || rel).replace(/^\/+/, ''),
    message: 'Файл «' + pathMod.basename(outSafe.abs) + '» создан из «' + pathMod.basename(safe.abs)
      + '»: ' + res.what + '. Оригинал не изменён.',
  });
  return attachChangedAgentFile(db, user, a, payload);
}

async function saveArtifact(db, card, doc) {
  const docGen = require('./document-generator');
  try {
    const res = await docGen.saveDocumentsForEntity(
      card.entityKind, card.entityId, [doc], db
    );
    const saved = (res && Array.isArray(res.saved)) ? res.saved : [];
    const entry = saved.find((x) => x && x.filename === doc.filename) || saved[0];
    if (!entry) return { ok: false, error: 'файл не зарегистрирован в карточке' };
    const rel = String(entry.file_path || entry.path || '').replace(/^\/+/, '');

    // ── PDF-сиблинг (01.12.2026, этап 16) ────────────────────────────────
    // `saveDocumentsForEntity` для docx/xlsx собирает рядом PDF через
    // libreoffice: он нужен для ПРЕВЬЮ в браузере, потому что DOCX и XLSX
    // браузер не показывает нативно. Ищем его в списке сохранённых по
    // замене расширения — так имя не угадывается, а берётся фактическое.
    let previewUrl = '';
    let previewSize = null;
    if (/\.(docx|xlsx)$/i.test(String(entry.filename || ''))) {
      const base = String(entry.filename).replace(/\.(docx|xlsx)$/i, '');
      const pdf = saved.find((x) => x && x !== entry
        && new RegExp('^' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.pdf$', 'i')
          .test(String(x.filename || '')));
      if (pdf) {
        const prel = String(pdf.file_path || pdf.path || '').replace(/^\/+/, '');
        if (prel) { previewUrl = '/' + prel; previewSize = pdf.size || null; }
      }
    }

    return {
      ok: true, entry,
      url: rel ? '/' + rel : '',
      preview_url: previewUrl || (rel ? '/' + rel : ''),
      preview_size: previewSize,
    };
  } catch (e) {
    return { ok: false, error: 'файл не сохранён в карточке — ' + (e && e.message ? e.message : 'ошибка') };
  }
}

/**
 * Данные отчёта из сметы сессии — в форму, которую ждёт
 * `document-generator.generateDirectorReportDocx`.
 *
 * Это ПЕРЕКЛАДКА полей, а не расчёт: все суммы берутся из `totals` движка.
 * Своих формул цены здесь нет — иначе отчёт разошёлся бы со сметой.
 */
function reportInputFromDraft(smeta) {
  const s = smeta || {};
  const t = s.totals || {};
  const p = s.params || {};
  const rows = Array.isArray(s.rows) ? s.rows : [];

  // Состав работ — строки секции F (перечень работ) или первые строки
  // ведомости: отчёту нужен человеческий список, а не коды статей.
  const workLines = rows
    .filter((r) => r && (r.section === 'F' || r.kind === 'info') && String(r.name || '').trim())
    .map((r) => ({ title: String(r.name) }));
  const worksList = workLines.length
    ? workLines
    : rows.filter((r) => r && r.kind === 'line').slice(0, 20).map((r) => ({ title: String(r.name || '') }));

  // Бригада: движок уже посчитал фактическую численность. Разбивка по ролям
  // нужна генератору отдельными полями — иначе в отчёте будет «0 мастеров,
  // 0 рабочих» при живой бригаде в смете (это уже был дефект Quick 19.06).
  const crewSize = Number(t.crew_headcount) || Number(p.workers_per_shift) || 0;
  const shifts = Number(p.shifts_per_day) || 1;
  const crew = Array.isArray(s.crew) ? s.crew : [];
  const countBy = (re) => crew.reduce((sum, c) => {
    const code = String((c && (c.role_code || c.code)) || '').toLowerCase();
    const role = String((c && (c.role || c.name)) || '').toLowerCase();
    return re.test(code) || re.test(role) ? sum + (Number(c.count) || 0) : sum;
  }, 0);
  const foremenCount = countBy(/master|мастер|бригадир/);
  const workersCount = countBy(/worker|слесар|рабоч|исполн|welder|свар|assembler|монтаж/);
  const observersCount = countBy(/observer|наблюда/);
  const itrCount = countBy(/itr|итр|safety|pto|chemist/);

  // Тексты анализа из черновика: без них генератор пойдёт в AI за резюме
  // (лишний платный вызов) или подставит шаблонную фразу «Заказчик запросил
  // выполнение работ, объём —». РП ждёт свой анализ, а не заглушку.
  const aiMeta = (s.ai_meta && typeof s.ai_meta === 'object') ? s.ai_meta : {};
  const ana = (aiMeta.analysis && typeof aiMeta.analysis === 'object') ? aiMeta.analysis : {};
  const analysisOut = { works_list: worksList };
  if (ana.summary) analysisOut.summary = String(ana.summary);
  if (ana.section_2_text) analysisOut.section_2_text = String(ana.section_2_text);
  if (Array.isArray(ana.warnings)) analysisOut.warnings = ana.warnings;
  if (Array.isArray(ana.recommendations)) analysisOut.recommendations = ana.recommendations;

  return {
    estimate: {
      title: (s.meta && s.meta.title) || '',
      crew_count: crewSize,
      foremen_count: foremenCount,
      workers_count: workersCount,
      observers_count: observersCount,
      itr_count: itrCount || 1,
      shifts_per_day: shifts,
      work_days: Number(t.work_days) || Number(p.work_days) || 0,
      road_days: Number(p.road_days) || 0,
      markup_multiplier: Number(t.markup) || Number(p.markup) || 0,
      material_markup: Number(p.material_markup) || 0
    },
    calculation: {
      personnel: crew.map((c) => ({ role: c.role || c.name, count: c.count, rate_per_day: c.rate })),
      chemistry: Array.isArray(s.mtr)
        ? s.mtr.map((m) => ({ name: m.name, qty: m.qty, unit: m.unit, price: m.price }))
        : []
    },
    totals: {
      total_cost: Number(t.cost) || 0,
      total_with_vat: Number(t.price_with_vat) || 0,
      price_no_vat: Number(t.price_no_vat) || 0,
      vat_pct: Number(t.vat_pct) || Number(p.vat) * 100 || 22,
      markup_multiplier: Number(t.markup) || Number(p.markup) || 0,
      material_markup: Number(p.material_markup) || 0
    },
    settings: {},
    analysis: analysisOut
  };
}

/**
 * DOCX → PDF тем же способом, что письма и ОБС: libreoffice.
 *
 * Своей «второй» конвертации не делаем — иначе PDF перестанет совпадать с
 * Word, а именно на этом в проекте уже были дефекты вёрстки. Нет libreoffice
 * — честный null, а не «PDF, который на самом деле HTML».
 *
 * @returns {Promise<Buffer|null>}
 */
async function docxToPdfBuffer(docxBuf) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mimir-report-'));
  try {
    const docxPath = path.join(tmpDir, 'report.docx');
    await fsp.writeFile(docxPath, docxBuf);
    let pdfPath = null;
    try {
      const { convertDocxToPdf } = require('./letter/_shared');
      pdfPath = convertDocxToPdf(docxPath, tmpDir);
    } catch (_) {
      pdfPath = null;
    }
    if (!pdfPath || !fs.existsSync(pdfPath)) return null;
    return await fsp.readFile(pdfPath);
  } finally {
    try {
      for (const f of await fsp.readdir(tmpDir)) {
        await fsp.unlink(path.join(tmpDir, f)).catch(() => {});
      }
      await fsp.rmdir(tmpDir).catch(() => {});
    } catch (_) { /* tmp */ }
  }
}

/**
 * Достроить отчёт: при необходимости DOCX → PDF, затем сохранить в карточку.
 *
 * @param {object} db
 * @param {object} card — результат cardForSession
 * @param {{docxBuf:Buffer, format:'docx'|'pdf', baseName:string, kind:string}} p
 * @returns {Promise<string>} JSON-строка ответа инструмента
 */
async function finishReportArtifact(db, card, p) {
  const docxBuf = p.docxBuf;
  if (!Buffer.isBuffer(docxBuf) || !docxBuf.length) {
    return fail('FILE_IO', 'не удалось: генератор отчёта вернул пустой файл');
  }
  const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const base = String(p.baseName || 'report').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);

  if (p.format === 'pdf') {
    // PDF только из DOCX: HTML→PDF дал бы вёрстку, не совпадающую с Word,
    // а отчёт заказчику — не черновик.
    const pdfBuf = await docxToPdfBuffer(docxBuf);
    if (!pdfBuf || !pdfBuf.length) {
      return 'не удалось: PDF не собран — на сервере нет libreoffice. '
        + 'Отчёт в Word собирается: повторите с format=docx';
    }
    const filename = base + '_' + stamp + '.pdf';
    const savedPdf = await saveArtifact(db, card, {
      filename, buffer: pdfBuf, mime: 'application/pdf', kind: String(p.kind || 'mimir_report') + '_pdf'
    });
    if (!savedPdf.ok) return 'не удалось: ' + savedPdf.error;
    return JSON.stringify({
      ok: true,
      file: filename,
      url: savedPdf.url,
      format: 'pdf',
      message: 'Отчёт создан'
    });
  }

  const filename = base + '_' + stamp + '.docx';
  const saved = await saveArtifact(db, card, {
    filename, buffer: docxBuf, mime: DOCX_MIME, kind: p.kind || 'mimir_report'
  });
  if (!saved.ok) return 'не удалось: ' + saved.error;
  // preview_url — PDF-сиблинг: браузер не показывает DOCX нативно, а РП
  // должен увидеть документ в ленте, а не гадать по имени файла.
  return JSON.stringify({
    ok: true,
    file: filename,
    url: saved.url,
    preview_url: saved.preview_url,
    mime: DOCX_MIME,
    size: docxBuf.length,
    format: 'docx',
    message: 'Отчёт создан'
  });
}

/** Корень загрузок проекта (UPLOAD_DIR может быть абсолютным). */
function uploadRootAbs() {
  const raw = process.env.UPLOAD_DIR || './uploads';
  return path.isAbsolute(raw) ? raw : path.resolve(__dirname, '..', '..', raw);
}

/**
 * Все каталоги, куда сервис реально кладёт файлы.
 *
 * `uploadRootAbs()` читает `UPLOAD_DIR`, а `document-generator`
 * (`saveDocumentsForEntity`) считает корень от своего расположения
 * (`<repo>/uploads`) и env не смотрит. На проде путь один и тот же
 * (`UPLOAD_DIR=./uploads`), но при абсолютном UPLOAD_DIR файл, только что
 * сохранённый `fill_form`, не нашёлся бы в `attach_filled_form`.
 * Поэтому ищем в обоих корнях и берём тот, где файл есть.
 */
function uploadRoots() {
  const roots = [uploadRootAbs()];
  const repoRoot = path.resolve(__dirname, '..', '..', 'uploads');
  if (!roots.includes(repoRoot)) roots.push(repoRoot);
  return roots;
}

/**
 * Путь из аргументов модели → относительный путь внутри uploads/.
 *
 * Класс дефекта — path traversal: `uploads/../.env` дал бы привязку к
 * карточке любого файла на диске. Поэтому: без схемы, без диска, без `..`,
 * без каталога `private` (он не раздаётся статикой — ссылка была бы битой).
 *
 * @returns {string|null} — 'mail/2026-10-20/x/КП.pdf' или null
 */
function safeUploadRel(raw) {
  let s = String(raw || '').trim();
  if (!s || s.includes('\u0000')) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  s = s.replace(/^[\\/]+/, '');
  s = s.replace(/^uploads[\\/]/i, '');
  s = s.replace(/\\/g, '/');
  if (!s || /^[a-z]:/i.test(s)) return null;
  const parts = s.split('/');
  if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) return null;
  if (parts[0].toLowerCase() === 'private') return null;
  return parts.join('/');
}

/**
 * Найти файл на диске внутри uploads/.
 *
 * Порядок: явный `file_url` → запись в `documents` тендера → вложения письма
 * заявки → `manual_documents` заявки → типовые каталоги карточки. Содержимое
 * не копируется: привязываем тот же файл, что уже лежит в загрузках.
 *
 * @returns {Promise<{ok:true, abs:string, rel:string, mime:string, size:number}|
 *                   {ok:false, error:string}>}
 */
async function locateUploadFile(db, ref, name, fileUrl) {
  // Корней может быть два (UPLOAD_DIR и <repo>/uploads) — см. uploadRoots.
  // Файл ищем в каждом: генераторы пишут в корень от своего расположения.
  const roots = uploadRoots();
  const inside = (base, abs) => {
    const relp = path.relative(base, abs);
    return relp && !relp.startsWith('..') && !path.isAbsolute(relp);
  };
  const pack = (base, abs, mime) => {
    const rel = 'uploads/' + path.relative(base, abs).replace(/\\/g, '/');
    let size = 0;
    try { size = fs.statSync(abs).size; } catch (_) { size = 0; }
    const ext = path.extname(abs).toLowerCase();
    let type = String(mime || '');
    if (!type) {
      try { type = require('../lib/upload-ext').safeContentType(ext, null); } catch (_) { type = ''; }
    }
    return { ok: true, abs, rel, mime: type || 'application/octet-stream', size };
  };
  const check = (raw) => {
    const rel = safeUploadRel(raw);
    if (!rel) return null;
    for (const base of roots) {
      const abs = path.resolve(base, rel);
      if (!inside(base, abs)) continue;
      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return pack(base, abs, null);
      } catch (_) { /* нет файла */ }
    }
    return null;
  };

  if (fileUrl) {
    const hit = check(fileUrl);
    if (hit) return hit;
  }

  const want = String(name || '').trim();
  if (!want) return { ok: false, error: 'не указано имя файла' };

  // Документ тендера: резолвер тот же, что у OCR (понимает file_url,
  // download_url, filename и поиск по подпапкам uploads).
  if (ref.tender_id) {
    const r = await db.query(
      `SELECT filename, original_name, download_url, file_url, mime_type
         FROM documents
        WHERE tender_id = $1 AND (original_name = $2 OR filename = $2)
        ORDER BY id DESC LIMIT 1`,
      [ref.tender_id, want]
    ).catch(() => ({ rows: [] }));
    const row = r.rows[0];
    if (row) {
      const pdfOcr = require('./pdf-ocr');
      const abs = pdfOcr.resolveDocumentPath(row);
      const hitRoot = abs ? roots.find((b) => inside(b, abs)) : null;
      if (abs && hitRoot) return pack(hitRoot, abs, row.mime_type);
      return { ok: false, error: 'файл «' + want + '» числится в карточке, но на диске его нет' };
    }
  }

  if (ref.pre_tender_id) {
    const pt = (await db.query(
      `SELECT email_id, manual_documents FROM pre_tender_requests WHERE id = $1`,
      [ref.pre_tender_id]
    ).catch(() => ({ rows: [] }))).rows[0] || {};

    if (pt.email_id) {
      const r = await db.query(
        `SELECT file_path, filename, original_filename, mime_type
           FROM email_attachments
          WHERE email_id = $1 AND (filename = $2 OR original_filename = $2)
          ORDER BY id LIMIT 1`,
        [pt.email_id, want]
      ).catch(() => ({ rows: [] }));
      const row = r.rows[0];
      if (row) {
        const pdfOcr = require('./pdf-ocr');
        const abs = pdfOcr.resolveDocumentPath({
          filename: row.file_path || row.filename,
          file_url: row.file_path
        });
        const hitRoot = abs ? roots.find((b) => inside(b, abs)) : null;
        if (abs && hitRoot) return pack(hitRoot, abs, row.mime_type);
      }
    }

    const manual = Array.isArray(pt.manual_documents) ? pt.manual_documents : [];
    const hit = manual.find(
      (m) => firstOf(m.original_name, m.filename).toLowerCase() === want.toLowerCase()
    );
    if (hit) {
      const got = check(hit.path || hit.file_path);
      if (got) return got;
      return { ok: false, error: 'файл «' + want + '» есть в карточке, но на диске не найден' };
    }
  }

  // Типовые каталоги карточки: сюда кладут файлы загрузчики UI и Мимир.
  const id = Number(ref.tender_id) || Number(ref.pre_tender_id) || 0;
  if (id) {
    const dirs = ref.tender_id
      ? ['tender_docs', 'tkp', 'rp_estimates', 'rp_reports', 'rp_tkp']
      : ['pre_tenders', 'pre_tender_docs'];
    for (const dir of dirs) {
      for (const base of roots) {
        const sub = path.join(base, dir, String(id));
        try {
          if (!fs.existsSync(sub) || !fs.statSync(sub).isDirectory()) continue;
          const files = fs.readdirSync(sub);
          const exact = files.find((f) => f.toLowerCase() === want.toLowerCase());
          if (exact) return pack(base, path.join(sub, exact), null);
        } catch (_) { /* каталога нет */ }
      }
    }
  }

  return {
    ok: false,
    error: 'файл «' + want + '» не найден в загрузках проекта — '
      + 'сначала загрузите его в карточку или укажите file_url'
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// ФОРМЫ ЗАКАЗЧИКА (этап 0ц, 23.11.2026)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Найти файл формы на диске: по `document_id` из карточки или по `file_path`
 * внутри uploads/.
 *
 * `document_id` — основной путь: РП видит документ в карточке тендера, а не
 * путь на сервере. `file_path` оставлен для файлов, которые Мимир положил сам
 * (например, заполненная форма из прошлого шага).
 *
 * ── Права проверяются ЗДЕСЬ (дефект D1 аудита 23.11.2026) ────────────────
 * `assertObjectAccess` видит только `tender_id` из аргументов МОДЕЛИ, а не
 * сам документ. Без сверки `documents.tender_id` РП тендера 1 мог передать
 * `document_id` документа тендера 999 и прочитать чужую анкету. Поэтому для
 * `document_id` обязателен `tender_id` и его совпадение; для `file_path` —
 * путь должен лежать в каталоге ИМЕННО этой карточки.
 *
 * @returns {Promise<{ok:true, abs:string, rel:string, name:string, mime:string}|
 *                   {ok:false, notFound?:boolean, error:string}>}
 */
async function resolveFormFile(db, args) {
  const a = args || {};
  const docId = Number(a.document_id) || 0;
  const tenderId = Number(a.tender_id) || 0;
  const preId = Number(a.pre_tender_id) || 0;

  if (docId) {
    if (!tenderId && !preId) {
      return {
        ok: false,
        error: 'нужен tender_id (или pre_tender_id) вместе с document_id — '
          + 'без него нельзя проверить, что документ принадлежит этой карточке'
      };
    }
    const have = await tableColumns(db, 'documents');
    if (!have.size) return { ok: false, error: 'таблицы documents нет в этой базе' };
    const sel = ['id', 'filename', 'original_name', 'mime_type',
      have.has('tender_id') ? 'tender_id' : 'NULL::integer AS tender_id',
      have.has('file_url') ? 'file_url' : 'NULL::text AS file_url',
      have.has('download_url') ? 'download_url' : 'NULL::text AS download_url'
    ].join(', ');
    const row = (await db.query(
      `SELECT ${sel} FROM documents WHERE id = $1 LIMIT 1`, [docId]
    )).rows[0];
    if (!row) return { ok: false, notFound: true, error: 'документа #' + docId + ' нет в карточке' };

    // Документ обязан принадлежать ТОЙ карточке, к которой РП имеет доступ.
    // «Не тот тендер» — это отказ в доступе, а не «не найдено»: модель не
    // должна решить, что документа не существует, и искать другой.
    const docTender = Number(row.tender_id) || 0;
    if (!docTender) {
      return {
        ok: false,
        error: 'документ #' + docId + ' не привязан к тендеру — форму заполнять не из чего'
      };
    }
    if (docTender !== tenderId) {
      return {
        ok: false,
        error: 'документ #' + docId + ' принадлежит другому тендеру — '
          + 'форму этой карточки заполнять нельзя'
      };
    }

    const pdfOcr = require('./pdf-ocr');
    const abs = pdfOcr.resolveDocumentPath(row);
    if (!abs) {
      return {
        ok: false,
        error: 'файл «' + (row.original_name || row.filename || docId) + '» числится в карточке, '
          + 'но на диске его нет — загрузите заново'
      };
    }
    const base = uploadRootAbs();
    const rel = 'uploads/' + path.relative(base, abs).replace(/\\/g, '/');
    return {
      ok: true,
      abs,
      rel,
      name: String(row.original_name || row.filename || path.basename(abs)),
      mime: String(row.mime_type || ''),
      ext: path.extname(String(row.original_name || row.filename || abs))
    };
  }

  const raw = String(a.file_path || a.file_url || a.path || '').trim();
  if (!raw) {
    // ── Подсказка по существу (дефект 05.12.2026) ──────────────────────
    // РП присылает форму в ЧАТ, и она ложится в `agent_files/<user>/`.
    // Первая версия отвечала «нужен document_id или file_path внутри
    // uploads/» и не подсказывала, что файл из чата тоже подходит. Из-за
    // этого сценарий «прислал форму → заполни» упирался в отказ.
    return {
      ok: false,
      error: 'нужен файл формы: document_id (документ карточки тендера), '
        + 'либо file_path внутри uploads/, либо path файла, присланного в чат '
        + '(он лежит в agent_files/<ваш-id>/)'
    };
  }

  // ── Файл, присланный в чат (agent_files/<uid>/…) ─────────────────────
  // Это ГЛАВНЫЙ сценарий «прислал мне форму — заполни»: вложение чата
  // сохраняется в рабочую папку пользователя. Отдаём его напрямую, без
  // привязки к карточке: человек сам его прислал, чужое не читаем.
  //
  // Путь может прийти тремя видами:
  //   • `probe.xlsx`                         — имя в своей папке;
  //   • `agent_files/1/probe.xlsx`           — полный путь;
  //   • `/uploads/agent_files/1/probe.xlsx`  — как его отдаёт UI.
  // Раньше регулярка требовала цифру сразу, и простое имя не проходило:
  // инструмент отвечал «файл вне каталога карточки» на файл из чата.
  const agentFile = await (async () => {
    const uid = Number(a.__userId) || 0;
    if (!uid) return null;
    let tail = String(raw).replace(/\\/g, '/').trim();
    tail = tail.replace(/^\/+/, '');
    const pref = tail.match(/^(?:uploads\/)?agent_files\/(\d+)\/(.+)$/);
    if (pref) {
      if (Number(pref[1]) !== uid) return null;   // чужая папка — не наше
      tail = pref[2];
    } else if (tail.includes('/')) {
      return null;                                // путь с папкой — не аген­тский
    }
    if (!tail) return null;
    const af = require('./agent-files');
    const safe = await af.safePath(uid, tail, { mustExist: true }).catch(() => null);
    if (!safe || !safe.ok) return null;
    return {
      ok: true,
      abs: safe.abs,
      rel: 'agent_files/' + uid + '/' + tail,
      name: path.basename(safe.abs),
      mime: '',
      ext: path.extname(safe.abs)
    };
  })();
  if (agentFile) return agentFile;

  const relIn = safeUploadRel(raw);
  if (!relIn) return { ok: false, error: 'некорректный путь файла: ' + raw.slice(0, 120) };

  // ── Файл из uploads БЕЗ карточки (решение 05.12.2026) ─────────────────
  // Без тендера разрешаем только «нейтральные» папки, не привязанные к
  // чужой карточке: `tmp/` (рабочие файлы), `tkp/` и `doc-hub/` без id.
  // Каталоги вида `tender_docs/<id>/` по-прежнему требуют совпадения id —
  // иначе, зная путь, можно прочитать чужой счёт.
  //
  // Это не «дыра ради удобства»: файл должен быть уже доступен
  // пользователю, а `uploads/tmp/` — общая рабочая папка, как `agent_files`.
  const NEUTRAL = ['tmp/', 'doc-hub/', 'chat/'];
  const allowed = [];
  if (tenderId) {
    allowed.push('tender_docs/' + tenderId + '/', 'tenders/' + tenderId + '/',
      'tkp/' + tenderId + '/', 'rp_tkp/' + tenderId + '/');
  }
  if (preId) {
    allowed.push('pre_tender_docs/' + preId + '/', 'pre_tenders/' + preId + '/');
  }
  // Без карточки — только нейтральные папки, а не «что угодно».
  allowed.push(...NEUTRAL);

  const norm = relIn.replace(/\\/g, '/');
  const allowedHit = allowed.some((p) => norm.toLowerCase().startsWith(p.toLowerCase()));
  if (!allowedHit) {
    // ── Подсказка вместо тупика ────────────────────────────────────────
    // Раньше здесь было «лежит вне каталога этой карточки — заполнять можно
    // только её собственные файлы», и РП, приславший файл в чат, получал
    // отказ без выхода. Теперь говорим, как сделать правильно.
    return {
      ok: false,
      error: 'файл «' + norm.slice(0, 120) + '» лежит в каталоге чужой карточки. '
        + 'Заполнять можно: файл, присланный в чат (agent_files/), '
        + 'либо файл своей карточки (tender_docs/<свой-id>/), '
        + 'либо рабочий файл из uploads/tmp/'
    };
  }

  for (const base of uploadRoots()) {
    const abs = path.resolve(base, relIn);
    const relCheck = path.relative(base, abs);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
    try {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    } catch (_) { continue; }
    return {
      ok: true,
      abs,
      rel: 'uploads/' + relIn,
      name: path.basename(abs),
      mime: '',
      ext: path.extname(abs)
    };
  }
  return { ok: false, notFound: true, error: 'файла «' + relIn + '» нет на диске' };
}

/** Читать файл формы в память с понятной ошибкой вместо ENOENT. */
function readFormBuffer(absPath) {
  try {
    return { ok: true, buffer: fs.readFileSync(absPath) };
  } catch (e) {
    return {
      ok: false,
      error: 'файл не прочитан: ' + (e && e.message ? e.message : 'ошибка чтения')
    };
  }
}

/**
 * Сохранить заполненную форму в карточку тем же путём, что остальные
 * генераторы (`saveDocumentsForEntity`): файл ложится в
 * `uploads/<kind>_docs/<id>/`, запись — в JSONB карточки, UI её видит.
 *
 * `kind` записи — `mimir_filled_form`: по нему в карточке понятно, что файл
 * собрал Мимир, и автопрунинг версий его не тронет (он чистит только сметы и
 * отчёты директора).
 */
async function saveFilledForm(db, entityKind, entityId, p) {
  const docGen = require('./document-generator');
  try {
    const res = await docGen.saveDocumentsForEntity(entityKind, entityId, [{
      filename: p.filename,
      buffer: p.buffer,
      mime: p.mime,
      kind: 'mimir_filled_form'
    }], db);
    const saved = (res && Array.isArray(res.saved)) ? res.saved : [];
    const entry = saved.find((x) => x && x.filename === p.filename) || saved[0];
    if (!entry) return { ok: false, error: 'файл не зарегистрирован в карточке' };
    const rel = String(entry.file_path || entry.path || '').replace(/^\/+/, '');
    return { ok: true, entry, url: rel ? '/' + rel : '' };
  } catch (e) {
    return { ok: false, error: 'файл не сохранён в карточке — ' + (e && e.message ? e.message : 'ошибка') };
  }
}

/** Имя заполненного файла: исходное + «_заполненная», расширение то же. */
function filledName(originalName, kind, outputName) {
  const given = String(outputName || '').trim();
  if (given) {
    const safe = given.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 180);
    if (/\.(docx|xlsx)$/i.test(safe)) return safe;
    return safe + '.' + kind;
  }
  const base = String(originalName || ('форма.' + kind)).replace(/[\\/:*?"<>|]+/g, '_');
  const ext = path.extname(base) || ('.' + kind);
  const stem = base.slice(0, base.length - ext.length).replace(/[_\s]+$/, '');
  return (stem + '_заполненная' + ext).slice(0, 200);
}

/**
 * Название похоже на форму заявки, а не на ТЗ или счёт.
 *
 * Русские слова ищутся подстрокой (в «заявка_на_участие» нет границ слов).
 * Латинские — двумя способами: целым словом (`form`, `offer`) и основой без
 * хвоста (`zayavk`, `anket`, `deklar`) — у заказчиков сплошь
 * `zayavka_uchastnika.docx`, и требование границы после основы отбрасывало
 * такую форму в «прочие». Граница ПЕРЕД основой обязательна: иначе `form`
 * совпадёт с «information».
 */
const FORM_NAME_CYR = /(форм|заявк|анкет|согласи|предложен|декларац|участник|опросн)/i;
const FORM_NAME_LAT_WORD = /(^|[^a-z0-9])(form|forms|offer|bid|consent)([^a-z0-9]|$)/i;
const FORM_NAME_LAT_STEM = /(^|[^a-z0-9])(anket|application|questionnaire|declaration|zayavk|zaiavk|zapros|soglas|deklar|predlozh|uchastn)/i;
function looksLikeFormName(name) {
  const s = String(name || '');
  return FORM_NAME_CYR.test(s) || FORM_NAME_LAT_WORD.test(s) || FORM_NAME_LAT_STEM.test(s);
}

// ═══════════════════════════════════════════════════════════════════════════
// ОПРЕДЕЛЕНИЯ ИНСТРУМЕНТОВ (OpenAI-совместимый формат)
// ═══════════════════════════════════════════════════════════════════════════

const DEFS = [
  {
    type: 'function',
    function: {
      name: 'generate_image',
      description: 'Сгенерировать картинку по описанию и прислать её в чат. Вызывай, '
        + 'когда просят «нарисуй», «сгенерируй картинку», «сделай иллюстрацию», '
        + '«покажи как это выглядит». Лимит 20 запросов и 20 картинок в сутки. '
        + 'Требует подтверждения: генерация тратит деньги.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Что нарисовать. Чем конкретнее, тем лучше' },
          style: {
            type: 'string',
            enum: ['photo', 'illustration', 'logo', 'diagram'],
            description: 'photo — фото (по умолчанию); illustration — иллюстрация; '
              + 'logo — знак; diagram — схема'
          },
          size: {
            type: 'string',
            enum: ['1024x1024', '1344x768', '768x1344'],
            description: 'Квадрат (по умолчанию), альбом, портрет'
          },
          count: { type: 'integer', description: 'Сколько вариантов, 1-4 (по умолчанию 1)' }
        },
        required: ['prompt']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_products',
      description: 'Найти товар в номенклатуре и на складе по названию или артикулу: '
        + 'остаток, единица, последняя цена и поставщик. Вызывай ПЕРВЫМ, когда речь '
        + 'о материалах, инструменте, расходниках, спецодежде — «есть ли у нас», '
        + '«сколько стоит», «что мы покупали». Возвращает id для get_product, '
        + 'get_price_history и compare_prices.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Название или артикул: «перчатки», «круг 125», «РВД»' },
          category: { type: 'integer', description: 'ID категории, если известен' },
          limit: { type: 'integer', description: 'Сколько строк вернуть, до 50 (по умолчанию 20)' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_product',
      description: 'Полная карточка товара: остаток по складам и местам, последние движения, '
        + 'история закупок с поставщиками и номерами счетов. Вызывай, когда нужны детали '
        + 'по конкретной позиции — «где лежит», «когда покупали», «что было последним».',
      parameters: {
        type: 'object',
        properties: {
          product_id: { type: 'integer', description: 'ID товара из search_products' },
          article: { type: 'string', description: 'Артикул, если ID нет' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_stock',
      description: 'Остатки на складе: что есть, сколько и где. low_only=true — что ниже '
        + 'минимального запаса. Вызывай на «что на складе», «чего не хватает», «пора заказывать».',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Фильтр по названию, необязательно' },
          low_only: { type: 'boolean', description: 'Только позиции ниже минимума' },
          limit: { type: 'integer', description: 'Сколько строк, до 100' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_price_history',
      description: 'История закупок по товару: у кого, когда, по какой цене, по какому счёту. '
        + 'Вызывай на «у кого мы покупали перчатки», «за сколько брали в прошлый раз», '
        + '«покажи все закупки по этой позиции». Отдельно помечает цены, пришедшие с рынка, '
        + 'а не из наших счетов.',
      parameters: {
        type: 'object',
        properties: {
          product_id: { type: 'integer', description: 'ID товара из search_products' },
          supplier_id: { type: 'integer', description: 'Только по этому поставщику' }
        },
        required: ['product_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_procurement',
      description: 'Закупки в пути: что заказано, у кого, куда и когда придет. '
        + 'Вызывай на «что мы заказали», «когда придет», «что в пути по этой работе».',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Фильтр по названию позиции' },
          status: { type: 'string', description: 'ordered / shipped / delivered / pending' },
          work_id: { type: 'integer', description: 'Только по этой работе' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_market',
      description: 'Поиск по витрине склада (маркетплейс): номенклатура (products) И '
        + 'единицы оборудования (equipment) — аппараты, станки, инструмент, техника '
        + 'со статусом «на складе/выдано/ремонт», серийными номерами, местом и паспортами. '
        + 'Вызывай на «какая техника есть», «есть ли у нас ПРЕУС / АВД / компрессор», '
        + '«где лежит аппарат», «сколько единиц в наличии». Возвращает kind (product|equipment), '
        + 'id, название, наличие, склад, цену, число паспортов. ТОЛЬКО ЧТЕНИЕ.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Название, марка, модель, серийный/инвентарный номер' },
          kind: {
            type: 'string',
            enum: ['all', 'product', 'equipment'],
            description: 'all — и товары, и оборудование (по умолчанию); equipment — только единицы техники'
          },
          availability: {
            type: 'string',
            enum: ['all', 'in_stock', 'order'],
            description: 'in_stock — только в наличии; order — чего нет на складе; all — всё'
          },
          has_passports: {
            type: 'string',
            enum: ['all', 'yes', 'no'],
            description: 'yes — только позиции с паспортом/документом; no — без документов'
          },
          limit: { type: 'integer', description: 'Сколько строк вернуть (по умолчанию 30, до 100)' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'compare_prices',
      description: 'Сравнить наши закупочные цены с рынком и между поставщиками: минимум, '
        + 'максимум, разброс, кто дешевле. Вызывай, когда спрашивают «дорого ли мы покупаем», '
        + '«есть ли дешевле», «сравни с рынком». Рыночные цены помечаются как требующие '
        + 'подтверждения — это поиск, а не прайс.',
      parameters: {
        type: 'object',
        properties: {
          product_id: { type: 'integer', description: 'ID товара из search_products' },
          query: { type: 'string', description: 'Название, если ID нет — найдёт первый подходящий' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_documents',
      description: 'Перечень документов тендера или заявки: имя, размер, роль, есть ли распознанный текст. Полных текстов не отдаёт — для чтения используй read_file.',
      parameters: {
        type: 'object',
        properties: {
          tender_id: { type: 'integer', description: 'ID тендера' },
          pre_tender_id: { type: 'integer', description: 'ID заявки (карточки канбана)' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Прочитать файл из каталога чата. Три способа: '
        + '(1) source/id из каталога — source=doc|agent|chat, id=N (например doc:4725, chat:3); '
        + '(2) по имени name внутри объекта (tender_id/pre_tender_id); '
        + '(3) файл из общей папки офиса — source="shared_drive" и path="путь/файл" '
        + '(сначала найди путь через list_shared_drive). '
        + 'mode=text — распознанный текст: отдаётся частями по limit символов, документ длиннее — '
        + 'дочитывай offset, пока не придёт «[документ прочитан полностью]». '
        + 'mode=pages — страницы картинками для схем и чертежей: PDF (до 10 страниц) и сканы PNG/JPG/WEBP/TIF. '
        + 'mode=xlsx (или файл .xlsx) — значения ячеек с АДРЕСАМИ (A1, B2), формулы как =…, даты dd.mm.yyyy; '
        + 'параметры sheet/range/limit — чтобы потом править через edit_agent_file(cells/range) или edit_shared_file.',
      parameters: {
        type: 'object',
        properties: {
          source: {
            type: 'string',
            enum: ['doc', 'agent', 'chat', 'shared_drive'],
            description: 'Откуда читать: doc — документ объекта, agent — созданный Мимиром, chat — загруженный в чат'
          },
          id: { type: 'string', description: 'ID из каталога файлов (N из doc:4725 / chat:3) или путь для agent' },
          offset: { type: 'integer', description: 'С какого символа читать (для дочитывания) — по умолчанию 0' },
          limit: { type: 'integer', description: 'Сколько символов вернуть — по умолчанию 60000' },
          name: { type: 'string', description: 'Имя файла ровно как в list_documents (если source/id не заданы)' },
          tender_id: { type: 'integer', description: 'ID тендера' },
          pre_tender_id: { type: 'integer', description: 'ID заявки' },
          mode: { type: 'string', enum: ['text', 'pages', 'xlsx'], description: 'text по умолчанию; pages — картинки страниц; xlsx — значения с адресами ячеек' },
          pages: { type: 'array', items: { type: 'integer' }, description: 'Номера страниц для mode=pages (с 1)' },
          sheet: { type: 'string', description: 'Для xlsx: имя листа (по умолчанию первый)' },
          range: { type: 'string', description: 'Для xlsx: диапазон вида A1:D50' },
          limit: { type: 'integer', description: 'Для xlsx: сколько строк показать (по умолчанию 200)' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Найти, в каком файле ЧАТА встречается фраза, число или шифр. Ищет по всем файлам '
        + 'беседы: документы объекта, созданные Мимиром, загруженные в чат. Возвращает source:id, '
        + 'имя, смещение и фрагмент вокруг совпадения — потом читай точное место через '
        + 'read_file(source, id, offset). Вызывай на «где написано Ø25×2», «в каком ТЗ объём 400», '
        + '«в каком файле про накипь» — вместо чтения всех документов подряд. ТОЛЬКО ЧТЕНИЕ.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Что искать: число, шифр, фраза (минимум 2 символа)' },
          scope: {
            type: 'string',
            enum: ['chat', 'all'],
            description: 'chat — только файлы беседы (по умолчанию), all — плюс все документы объекта'
          },
          limit: { type: 'integer', description: 'Сколько совпадений вернуть (по умолчанию 20, до 100)' },
          context: { type: 'integer', description: 'Сколько символов вокруг совпадения (400–2000, по умолчанию 400)' },
          tender_id: { type: 'integer', description: 'ID тендера (для scope=all)' },
          pre_tender_id: { type: 'integer', description: 'ID заявки (для scope=all)' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'find_in_document',
      description: 'Найти фрагмент в конкретном документе (±400 символов вокруг совпадения). Для точных цифр: шифр нормы, объём, номер ГОСТа. Если не знаешь, в каком файле искать — используй search_files.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Имя файла' },
          query: { type: 'string', description: 'Что искать' },
          limit: { type: 'integer', description: 'Сколько совпадений (по умолчанию 20, до 100)' },
          context: { type: 'integer', description: 'Символов вокруг совпадения (400–2000, по умолчанию 400)' },
          offset: { type: 'integer', description: 'Пропустить первые N совпадений (для продолжения)' },
          tender_id: { type: 'integer' },
          pre_tender_id: { type: 'integer' }
        },
        required: ['name', 'query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_analysis',
      description: 'Состояние анализа по сессии Мимира: этап, перечень объёмов (ДВ) '
        + 'с объёмами и часами, пробелы в данных, решение, план/расчёт, МТР. '
        + 'Позиции ДВ лежат в `tkp_quick_sessions.stage_state.positions` — НЕ в '
        + '`estimate_draft` (там смета, и часто пусто). ВСЕГДА вызывай этот '
        + 'инструмент, прежде чем сказать «не вижу» или «нет данных»: он отдаёт '
        + 'всё нужное, по строке на позицию. '
        + 'В КАЖДОЙ строке смотри `category_code`, `method_code`, `mh` и `norm.error` — '
        + 'это и есть причина, почему позиция не считается: '
        + 'нет категории → вызови expert_norms; есть категория, нет метода → подбери '
        + 'через expert_norms или patch_position; есть всё, но `mh` пустой → '
        + '`norm.error` объяснит, какого поля не хватает (Ø, длина трубки, объём контура); '
        + 'null в `mh` при заполненной норме — значит норма не нашла ставку, скажи об этом. '
        + 'Помечено `category_guessed` или `method_guessed` — категория/метод подобраны '
        + 'автоматически, назови это РП и предложи подтвердить.',
      parameters: {
        type: 'object',
        properties: { session_uid: { type: 'string', description: 'UID сессии tkp_quick_sessions' } },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_smeta',
      description: "Итоги просчёта по сессии: себестоимость, цена без НДС, с НДС, наценка, маржа. Деньги лежат в stage_state.calc (пересчёт) и estimate_draft (черновик). Вызывай, когда спросят про СУММЫ. Для позиций и объёмов — get_analysis. Если смета не собрана — так и скажи, не выдумывай цифры.",
      parameters: {
        type: 'object',
        properties: { session_uid: { type: 'string' } },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_tkp',
      description: "Список ТКП по тендеру ТЕКСТОМ: номер, тема, суммы без НДС и с НДС, статус, решение заказчика. Данные в таблице tkp по tender_id. Когда нужны кнопки выбора в чате — list_tkp (структурированный JSON). Когда нужен один документ с деталями — open_tkp.",
      parameters: {
        type: 'object',
        properties: { tender_id: { type: 'integer' } },
        required: ['tender_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_work',
      description: "Карточка работы: номер, название, статус, объект, заказчик, ИНН, суммы план/факт, РП, адрес. Данные в таблице works (по work_id или через tender_id). Вызывай для вопросов про объект и общие суммы. Для счетов — get_invoices, для актов — get_acts, для бригады — get_crew.",
      parameters: {
        type: 'object',
        properties: {
          work_id: { type: 'integer' },
          tender_id: { type: 'integer', description: 'Если известен тендер, а не работа' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_invoices',
      description: "Счета по работе: номер, дата, сумма, НДС, статус, оплачено. Данные в таблице invoices по work_id. Нужен work_id — его даёт get_work или get_analysis. Вызывай про оплату и долги. Для актов — get_acts.",
      parameters: {
        type: 'object',
        properties: { work_id: { type: 'integer' } },
        required: ['work_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_acts',
      description: "Акты по работе: номер, дата, сумма, статус, дата подписания и оплаты. Данные в таблице acts по work_id. У актов НЕТ tender_id — только work_id, его даёт get_work. Вызывай про закрывающие документы. Для счетов — get_invoices.",
      parameters: {
        type: 'object',
        properties: { work_id: { type: 'integer' } },
        required: ['work_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_customer',
      description: "Карточка контрагента по ИНН или названию + история: последние тендеры, работы, переписка. Данные: tenders, works, correspondence, counterparty_aliases. Вызывай про заказчика как организацию. Про конкретный объект — get_work.",
      parameters: {
        type: 'object',
        properties: {
          inn: { type: 'string' },
          name: { type: 'string', description: 'Часть названия' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'enrich_customer',
      description: "Дополнить карточку контрагента реквизитами из письма или документа: ИНН, КПП, ОГРН, название, телефон, почта, адрес. Заполняет ТОЛЬКО пустые поля, заполненное не перетирает; новые телефоны добавляет в контакты. Вызывай, когда РП говорит «дозаполни карточку», «у заказчика нет ИНН», «возьми реквизиты из письма». Нужен хотя бы один ключ поиска карточки: inn, phone или email. Если текста нет — передай email_id, текст возьмётся из письма.",
      parameters: {
        type: 'object',
        properties: {
          inn: { type: 'string', description: 'ИНН организации для поиска карточки' },
          phone: { type: 'string', description: 'Телефон для поиска карточки' },
          email: { type: 'string', description: 'Почта для поиска карточки (в т.ч. по домену)' },
          name: { type: 'string', description: 'Название организации' },
          kpp: { type: 'string', description: 'КПП, 9 цифр' },
          ogrn: { type: 'string', description: 'ОГРН, 13 или 15 цифр' },
          address: { type: 'string', description: 'Адрес организации' },
          text: { type: 'string', description: 'Текст письма или документа для разбора реквизитов' },
          email_id: { type: 'integer', description: 'ID письма: текст для разбора возьмётся из него' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_history',
      description: 'История по заказчику или объекту: прошлые тендеры (номер, предмет, статус, цена), работы (объект, суммы, сроки), последние звонки и письма. Помогает понять, работали ли с ним раньше и на каких условиях.',
      parameters: {
        type: 'object',
        properties: {
          customer_inn: { type: 'string', description: 'ИНН заказчика' },
          customer_name: { type: 'string', description: 'Часть названия заказчика' },
          limit: { type: 'integer', description: 'Сколько записей каждого типа, по умолчанию 5' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_crew',
      description: "Состав бригады работы: кто закреплён, роль, телефон. Данные в works.staff_ids_json + employees. Нужен work_id. Вызывай про людей на объекте. Для часов и дней — get_timesheet.",
      parameters: {
        type: 'object',
        properties: { work_id: { type: 'integer' } },
        required: ['work_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_timesheet',
      description: "Табель работы: отметки (дата, часы, начислено) и этапы командировки (дорога, МО, склад). Данные: field_checkins (смены, только status=completed) + field_trip_stages (этапы, status IN active/completed/approved/adjusted; cancelled/rejected НЕ входят). По work_id. Вызывай про отработанные дни и часы. Для суммы зарплаты — get_employee_earnings.",
      parameters: {
        type: 'object',
        properties: {
          work_id: { type: 'integer' },
          employee_name: { type: 'string', description: 'Фильтр по ФИО, часть строки' },
          from: { type: 'string', description: 'Дата с, YYYY-MM-DD' },
          to: { type: 'string', description: 'Дата по, YYYY-MM-DD' }
        },
        required: ['work_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_employee_earnings',
      description: "Заработок сотрудника по SSoT: ФОТ, суточные, дни, выплачено, бонусы, удержания. Считается ТОЛЬКО через getWorkerFinances — не SQL, иначе цифры разойдутся с бухгалтерией. Вызывай на вопрос «сколько заработал <ФИО>». Для ФОТ всей работы — get_fot.",
      parameters: {
        type: 'object',
        properties: {
          employee_name: { type: 'string', description: 'ФИО или его часть' },
          work_id: { type: 'integer' },
          work_name: { type: 'string', description: 'Название работы или заказчика, если ID неизвестен' }
        },
        required: ['employee_name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_fot',
      description: "ФОТ работы: сумма расходов категории fot и налог на ФОТ по ставке из настроек (55 процентов). Данные в work_expenses с category=fot, синк со смен через триггер V072. Вызывай про ФОТ объекта. Про одного человека — get_employee_earnings.",
      parameters: {
        type: 'object',
        properties: { work_id: { type: 'integer' } },
        required: ['work_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_correspondence',
      description: "Переписка: тема, дата, направление, статус. Только АКТУАЛЬНЫЕ редакции (is_current = true). Данные в correspondence по tender_id, pre_tender_id или counterparty_inn. Без фильтра is_current вернутся старые редакции — дубли. Вызывай про письма. Чтобы СОЗДАТЬ письмо — send_letter.",
      parameters: {
        type: 'object',
        properties: {
          work_id: { type: 'integer' },
          tender_id: { type: 'integer' },
          counterparty_inn: { type: 'string' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'describe_schema',
      description: "Схема БД: без параметра — список таблиц; с table_like — колонки подходящих таблиц. Читает information_schema живьём, кэш сбрасывается при миграции. Вызывай ПЕРЕД query_data, чтобы узнать точные имена колонок. Если таблицу создали только что и она не видна — force_refresh: true.",
      parameters: {
        type: 'object',
        properties: {
          table_like: { type: 'string', description: 'Часть имени таблицы' },
          force_refresh: { type: 'boolean', description: 'Перечитать схему, а не брать из кэша' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'show_preview',
      description: "Показать директору что-то на экране Мимир Live: таблицу, смету, отчёт, файл. "
        + "Вызывай, когда собеседник просит ПОКАЗАТЬ, а не просто назвать цифру: "
        + "«покажи смету по тендеру 412», «открой ведомость», «какой отчёт по работе 78». "
        + "Учти: содержимое ты всё равно достаёшь обычными инструментами (get_smeta, get_tkp, "
        + "list_documents, read_file). show_preview лишь даёт экрану знать, ЧТО показать, "
        + "и передаёт готовый блок. В голосовом чате вызывай ОДИН раз на запрос. "
        + "Для простого ответа цифрой НЕ вызывай.",
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['table', 'smeta', 'report', 'file', 'document'],
            description: 'Что именно показать'
          },
          title: { type: 'string', description: 'Заголовок панели, коротко' },
          ref: { type: 'string', description: 'Ссылка: номер тендера, id работы, имя файла или URL' },
          block: {
            type: 'object',
            description: 'Готовый блок для рендера: {type:"table", columns:[], rows:[], note} или {type:"file", url, name, mime}. Если не передан — экран возьмёт данные по ref.'
          }
        },
        required: ['kind']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ask_options',
      description: "Задать РП уточняющий вопрос КАРТОЧКОЙ с вариантами (2-7) и полем «свой вариант», "
        + "а не абзацем текста. Вызывай, когда без выбора РП ответ будет неверным: "
        + "какой метод расчёта, с НДС или без, какую бригаду, какой объект из нескольких, "
        + "какой формат файла. После вызова остановись — РП выберет вариант, и придёт его ответ. "
        + "НЕ вызывай для открытых вопросов, где вариантов не перечислить.",
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'Сам вопрос одной фразой' },
          options: {
            type: 'array',
            description: 'Варианты ответа, 2-7 штук',
            items: {
              type: 'object',
              properties: {
                value: { type: 'string', description: 'Что уйдёт как ответ РП (коротко)' },
                label: { type: 'string', description: 'Как покажем в карточке' },
                hint: { type: 'string', description: 'Пояснение под вариантом, если нужно' }
              },
              required: ['value', 'label']
            }
          },
          allow_custom: {
            type: 'boolean',
            description: 'Разрешить свой вариант. По умолчанию true'
          }
        },
        required: ['question', 'options']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'query_data',
      description: "SELECT-запрос по БД: только чтение, RBAC по роли, LIMIT 50, таймаут 5 с. В чат отдаёт до 40 строк (обрезано). Для Excel на 50+ строк НЕ листай query_data страницами — сразу export_query_xlsx(sql=…). ФОТ/табель: field_checkins только status='completed'; field_trip_stages — status IN ('active','completed','approved','adjusted'), cancelled/rejected не суммировать. Допуски сотрудников — employee_permits + permit_types (не employees.permits).",
      parameters: {
        type: 'object',
        properties: {
          sql: { type: 'string', description: 'SELECT или WITH ... SELECT' },
          reason: { type: 'string', description: 'Зачем нужен запрос — попадает в журнал' },
          limit: { type: 'integer', description: 'Сколько строк показать (по умолчанию 100, до 200)' },
          offset: { type: 'integer', description: 'Пропустить первые N строк (для продолжения)' }
        },
        required: ['sql', 'reason']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'export_query_xlsx',
      description: 'Выгрузить SELECT в Excel на сервере (до 5000 строк) и отдать файл в чат. '
        + 'Вызывай, когда РП просит «в Excel / таблицу / выгрузку» по данным БД '
        + '(пропуска, сотрудники, тендеры, расходы). НЕ гоняй query_data пачками '
        + 'и НЕ копируй строки вручную в write_agent_file / make_report_any — '
        + 'упрёшься в лимит шагов. Один SQL → один файл. Смету/ДВ/МТР CRM — '
        + 'только make_excel. Требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          sql: { type: 'string', description: 'SELECT или WITH ... SELECT; LIMIT добавится сам' },
          reason: { type: 'string', description: 'Зачем выгрузка — в журнал' },
          title: { type: 'string', description: 'Имя файла / заголовок, напр. «Пропуска МЛСП и ФСБ»' },
          path: { type: 'string', description: 'Имя файла, напр. «пропуска.xlsx»' },
          sheet: { type: 'string', description: 'Имя листа' },
          tender_id: { type: 'integer', description: 'Если известен — файл привяжется к карточке' },
          pre_tender_id: { type: 'integer' }
        },
        required: ['sql', 'reason']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Поиск в интернете: нормы ЕНиР/ГЭСН, свойства реагентов, характеристики оборудования, рыночные цены.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query']
      }
    }
  },

  // ── Запись: пока только заявка на подтверждение (этап 2) ────────────────
  {
    type: 'function',
    function: {
      name: 'create_analysis_session',
      description: 'Создать сессию разбора по заявке или тендеру, если её ещё нет. '
        + 'Вызывай, когда РП просит разобрать, посчитать или сделать ТКП, а сессии '
        + 'нет — не отправляй его в карточку. run_analysis создаёт сессию сам, '
        + 'этот инструмент нужен, когда сессия требуется отдельно. '
        + 'Подтверждения не требует: это внутренняя запись, разбор идёт сразу.',
      parameters: {
        type: 'object',
        properties: {
          tender_id: { type: 'integer', description: 'ID тендера' },
          pre_tender_id: { type: 'integer', description: 'ID заявки, если тендера ещё нет' },
          subject: { type: 'string', description: 'Предмет, если нужно уточнить название' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_analysis',
      description: "Запускает разбор документов в фоне и возвращает сразу (позиции появятся через 1-3 минуты). Документы и состояние лежат в tkp_quick_sessions. Вызывай на «разбери», «запусти анализ». Результат читай через get_analysis.",
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'UID сессии разбора (tkp_quick_sessions), если известен' },
          tender_id: { type: 'integer' },
          pre_tender_id: { type: 'integer' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'patch_position',
      description: "Изменить ОДНУ позицию ведомости объёмов: объём, единицу, часы, даты, гарант, люди, сутки, метод, технологию. Позиции лежат в tkp_quick_sessions.stage_state.positions. position_id: «p1», «1», «поз.1» или имя — число 1 нормализуется в p1 (и составные p1_*). Для 3 и более позиций — patch_positions (одна версия этапа, одна карточка). Чтобы РП смог закрыть анализ в карточке, на КАЖДОЙ строке нужны mh>0 и period_start/period_end. Требует подтверждения РП: правка меняет срок и деньги просчёта.",
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'UID сессии просчёта; можно не указывать — сервер подставит из контекста чата (или передай tender_id/pre_tender_id/work_id)' },
          position_id: {
            type: 'string',
            description: 'p1 / 1 / поз.1 / имя позиции — число нормализуется в pN'
          },
          patch: {
            type: 'object',
            description: 'Что менять в позиции. Поля: volume (объём), unit (единица), '
              + 'hours (часы → mh), people (человек в звене), days (сутки), '
              + 'period_start / period_end (даты работ строки, ISO или ДД.ММ.ГГГГ), '
              + 'is_warranty (true/false/null — пометка «гарант», на цену не влияет), '
              + 'visit_id, technology (технология), tech_equip (оборудование), '
              + 'category_code (вид работ), method_code (метод), fouling (загрязнение), '
              + 'thickness_mm, density_t_m3, dn_mm, length_m, area_per_plate_m2, '
              + 'deposit_type, rp_note, approved. '
              + 'Русские ключи: объём, единица, часы, технология, люди, дни, '
              + 'дата_начала, дата_конца, гарант.'
          }
        },
        required: ['position_id', 'patch']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'patch_positions',
      description: 'Изменить НЕСКОЛЬКО позиций ведомости объёмов за один вызов — одна версия этапа, '
        + 'одна карточка подтверждения. Используй, когда надо поправить 3+ позиции: '
        + 'patch_position правит только одну и упирается в лимит итераций (8). '
        + 'Требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'UID сессии просчёта; можно не указывать — сервер подставит из контекста чата (или передай tender_id/pre_tender_id/work_id)' },
          patches: {
            type: 'array',
            description: 'Список правок: [{position_id, patch}]. Максимум 100.',
            items: {
              type: 'object',
              properties: {
                position_id: { type: 'string', description: 'p1, 1 или имя позиции' },
                patch: { type: 'object', description: 'Те же поля, что у patch_position' }
              },
              required: ['position_id', 'patch']
            }
          }
        },
        required: ['patches']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_calc',
      description: 'Собрать смету по сессии: если план просчёта есть — пересчитывает `asgard_v1` из бригады/сроков/МТР, иначе показывает сохранённый черновик. Возвращает себестоимость, цену без НДС и с НДС, маржу. Требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'UID сессии просчёта; можно не указывать — сервер подставит из контекста чата (или передай tender_id/pre_tender_id/work_id)' },
          date_window: { type: 'integer', description: 'Срок заказчика в днях' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'preview_calc',
      description: 'What-if пересчёт сметы БЕЗ записи в сессию: «а если 2 бригады / срок 14 дней / маржа 30 %». '
        + 'Сравнивает текущие итоги с превью по overrides. Подтверждения НЕ требует — это только чтение. '
        + 'Чтобы применить цифры в карточку — потом run_calc или edit_finance.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' },
          tender_id: { type: 'integer', description: 'ID тендера — если session_uid неизвестен' },
          overrides: {
            type: 'object',
            description: 'Что меняем в превью (не пишется в БД)',
            properties: {
              crews: { type: 'number', description: 'Число бригад' },
              work_days: { type: 'number', description: 'Срок работ, дни' },
              shifts_per_day: { type: 'number', description: 'Смен в сутки' },
              margin_pct: { type: 'number', description: 'Целевая маржа, %' }
            }
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'diff_customer_xlsx',
      description: 'Сверить xlsx/csv заказчика (ведомость/ЛСР) с позициями ДВ сессии: лишние, пропущенные, '
        + 'расхождение объёма или единицы. Ничего не пишет и ничего не выдумывает — только строки из файла и из ДВ. '
        + 'Вызывай на «сравни ведомость заказчика», «что не сходится с нашей ДВ».',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия с ДВ' },
          tender_id: { type: 'integer', description: 'ID тендера (для поиска сессии и файла)' },
          document_id: { type: 'integer', description: 'ID документа из карточки' },
          file_path: { type: 'string', description: 'Путь внутри uploads/' },
          file_url: { type: 'string', description: 'Путь/URL файла в uploads/' },
          file_name: { type: 'string', description: 'Имя файла в карточке, если нет document_id' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_finance',
      description: "Изменить финансы просчёта: маржу, наценку, накладные, налог, скидку. Пересчитывает тем же движком, что карточка (asgard-smeta). Вызывай на «измени маржу на 30». Для правки строк сметы — edit_estimate.",
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта (tkp_quick_sessions.session_uid)' },
          patch: {
            type: 'object',
            description: 'Что менять. margin_pct — маржа в процентах к цене; markup — коэффициент наценки (×); '
              + 'material_markup — наценка на материалы (×); overhead_pct — накладные в процентах от прямых; '
              + 'tax_rate — налог на прибыль в процентах; discount — скидка в процентах от цены без НДС; '
              + 'неизвестные ключи отклоняются с ошибкой, а не игнорируются',
            properties: {
              margin_pct: { type: 'number', description: 'Маржа, % (например 30)' },
              markup: { type: 'number', description: 'Коэффициент наценки к себестоимости (например 1.4)' },
              material_markup: { type: 'number', description: 'Наценка на материалы (например 1.25)' },
              overhead_pct: { type: 'number', description: 'Накладные, % от прямых затрат (например 12)' },
              tax_rate: { type: 'number', description: 'Налог на прибыль, % (например 25)' },
              discount: { type: 'number', description: 'Скидка с цены без НДС, % (например 5)' }
            }
          }
        },
        required: ['patch']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'attach_to_card',
      description: 'Приложить уже существующий файл к карточке тендера или заявки. Файл ищется в загрузках проекта (uploads/) по file_url или по имени; содержимое НЕ перезаписывается. Для тендера запись идёт в documents, для заявки — в pre_tender_requests.manual_documents. Если файла нет на диске — честный отказ.',
      parameters: {
        type: 'object',
        properties: {
          tender_id: { type: 'integer', description: 'ID тендера — карточка, к которой приложить файл' },
          pre_tender_id: { type: 'integer', description: 'ID заявки, если файл к ней' },
          file_name: { type: 'string', description: 'Имя файла как его видит РП (original_name)' },
          file_url: { type: 'string', description: 'Путь файла внутри uploads/, например uploads/mail/2026-10-20/x/КП.pdf' }
        },
        required: ['file_name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'make_tkp',
      description: "Создать ТКП: по тендеру (суммы из закрытого просчёта), по заявке "
        + "(из её сметы) ИЛИ БЕЗ ОБЪЕКТА — свободное, когда состав и суммы обсуждены "
        + "в чате. Для свободного обязателен subject (предмет), позиции или сумма. "
        + "Возвращает PDF и Word на бланке с подписью и печатью — файлы приходят в чат. "
        + "Если ТКП уже есть — вернёт список вариантов. Требует подтверждения.",
      parameters: {
        type: 'object',
        properties: {
          tender_id: { type: 'integer', description: 'ID тендера (если ТКП по тендеру)' },
          pre_tender_id: { type: 'integer', description: 'ID заявки канбана — когда тендера ещё нет' },
          // ── Свободное ТКП (01.12.2026) ──────────────────────────────────
          subject: { type: 'string', description: 'Предмет ТКП. ОБЯЗАТЕЛЕН для свободного (без объекта): «Чистка теплообменников АВО, 12 шт»' },
          customer_name: { type: 'string', description: 'Заказчик для свободного ТКП' },
          customer_inn: { type: 'string', description: 'ИНН заказчика' },
          items: {
            type: 'array',
            description: 'Позиции для свободного ТКП: [{name, qty, unit, price}]',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                qty: { type: 'number' },
                unit: { type: 'string' },
                price: { type: 'number' }
              }
            }
          },
          total_sum: { type: 'number', description: 'Сумма без НДС, если позициями не передать' },
          final_sum: { type: 'number', description: 'Сумма с НДС (по умолчанию считается от total_sum)' },
          work_description: { type: 'string', description: 'Описание работ для свободного ТКП' },
          mode: {
            type: 'string',
            enum: ['full', 'short'],
            description: 'full — разбивка по работам, short — одна сводная строка (по умолчанию full)'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'preview_tkp',
      description: "Показать предпросмотр ТКП БЕЗ сохранения: суммы, позиции, PDF-адрес. НЕ пишет в БД. Вызывай ПЕРЕД make_tkp, чтобы РП увидел цифры до создания. Работает и для тендера, и для заявки (pre_tender_id).",
      parameters: {
        type: 'object',
        properties: {
          tender_id: { type: 'integer', description: 'ID тендера' },
          pre_tender_id: { type: 'integer', description: 'ID заявки канбана, если тендера ещё нет' },
          mode: {
            type: 'string',
            enum: ['full', 'short'],
            description: 'full — разбивка по работам, short — одна сводная строка (по умолчанию full)'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_tkp',
      description: 'Структурированный список ТКП тендера для выбора в чате: id, статус, форма КП, тема, суммы без НДС и с НДС, есть ли PDF, автор, дата. '
        + 'Отменённые (abandoned/cancelled/deleted) в список НЕ попадают — их число отдаётся отдельно в hidden_count. '
        + 'Бери этот инструмент, когда РП спрашивает «какие ТКП есть по тендеру» или нужно выбрать существующий вариант. get_tkp отдаёт то же текстом, здесь — JSON.',
      parameters: {
        type: 'object',
        properties: {
          tender_id: { type: 'integer', description: 'ID тендера' }
        },
        required: ['tender_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'open_tkp',
      description: 'Открыть существующий ТКП по id: тема, статус, форма КП, суммы, заказчик, контакт, число позиций и адрес готового PDF (preview_url — обычный GET). '
        + 'Ничего не меняет, подтверждения не требует. Если PDF ещё не собран, честно вернёт has_pdf: false — не выдумывай, что файл есть.',
      parameters: {
        type: 'object',
        properties: {
          tkp_id: { type: 'integer', description: 'ID ТКП (не тендера)' }
        },
        required: ['tkp_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_tkp',
      description: 'Изменить УЖЕ СОЗДАННЫЙ ТКП: текст и реквизиты (subject, work_description, payment_terms, deadline, customer_*, contact_*), финансы (discount_percent, validity_days) и пересобрать позиции из просчёта (rebuild_items: true). '
        + 'Правит только черновик (status=draft): отправленный ТКП менять нельзя — сначала верните в черновик в карточке. '
        + 'Текст проходит тот же линтер клиентского документа, что при создании (нет себестоимости, ФОТ, плейсхолдеров). Суммы пересчитываются на сервере.',
      parameters: {
        type: 'object',
        properties: {
          tkp_id: { type: 'integer', description: 'ID ТКП' },
          patch: {
            type: 'object',
            description: 'Что изменить. Текстовые: subject, work_description, payment_terms, deadline, customer_name, customer_inn, customer_address, contact_person, contact_phone, contact_email. Финансовые: discount_percent (0..99), validity_days (1..365). rebuild_items: true — пересобрать позиции из закрытого просчёта РП.',
            properties: {
              subject: { type: 'string' },
              work_description: { type: 'string' },
              payment_terms: { type: 'string' },
              deadline: { type: 'string' },
              customer_name: { type: 'string' },
              customer_inn: { type: 'string' },
              customer_address: { type: 'string' },
              contact_person: { type: 'string' },
              contact_phone: { type: 'string' },
              contact_email: { type: 'string' },
              discount_percent: { type: 'number', description: 'Скидка от итога с НДС, % (0..99)' },
              validity_days: { type: 'integer', description: 'Срок действия, дней (1..365)' },
              rebuild_items: { type: 'boolean', description: 'Пересобрать позиции из просчёта РП' }
            }
          }
        },
        required: ['tkp_id', 'patch']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'send_tkp',
      description: 'Отправить ТКП заказчику по e-mail с PDF во вложении — КЛИЕНТУ, действие необратимо. '
        + 'Требует подтверждения РП. Адрес берётся из аргумента email, иначе из contact_email ТКП. Ставит status=sent, sent_at=NOW(), sent_via=email и переводит тендер в «КП отправлено». '
        + 'Если адреса нет — честный отказ, а не «отправлено».',
      parameters: {
        type: 'object',
        properties: {
          tkp_id: { type: 'integer', description: 'ID ТКП' },
          email: { type: 'string', description: 'E-mail получателя, если в карточке его нет' },
          with_signature: { type: 'boolean', description: 'Подпись на PDF' },
          with_stamp: { type: 'boolean', description: 'Печать на PDF' }
        },
        required: ['tkp_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'make_excel',
      description: "Собрать Excel с ЖИВЫМИ формулами и сохранить в карточку. kind=smeta — смета (блоки A-H, формулы кол-во * цена * доля); kind=dv — ведомость объёмов; kind=mtr — материалы. Вызывай, когда нужна ТАБЛИЦА для правки. Для документа с текстом — make_report. Если make_excel упал — НЕ вызывай write_agent_file как «смету»: это подмена, скажи РП причину отказа и повтори make_excel после исправления.",
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта — для smeta и dv' },
          tender_id: { type: 'integer', description: 'Тендер — если сессии нет под рукой' },
          work_id: { type: 'integer', description: 'Работа — альтернатива тендеру' },
          kind: {
            type: 'string',
            enum: ['smeta', 'dv', 'mtr'],
            description: 'smeta — смета с формулами, dv — ведомость работ, mtr — материалы и техника (по умолчанию smeta)'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'make_report',
      description: "Собрать отчёт на бланке ООО Асгард-Сервис в карточку. kind=work_report / analysis / smeta_report; format=docx или pdf. Вызывай, когда нужен ДОКУМЕНТ с текстом и подписью. Для таблицы с формулами — make_excel.",
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' },
          tender_id: { type: 'integer', description: 'Тендер' },
          work_id: { type: 'integer', description: 'Работа' },
          kind: {
            type: 'string',
            enum: ['work_report', 'analysis', 'smeta_report'],
            description: 'work_report — отчёт директору (по умолчанию), analysis — чек-лист анализа, smeta_report — отчёт по смете'
          },
          format: {
            type: 'string',
            enum: ['docx', 'pdf'],
            description: 'docx (по умолчанию) или pdf'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'crm_discover',
      description: 'Каталог действий CRM, которые ЕСТЬ в системе помимо твоих инструментов. '
        + 'Без аргументов — список модулей со счётчиками (tenders, tasks, cash, telephony, ...). '
        + 'С module — адреса этого модуля. С query — поиск по всем модулям. '
        + 'Вызывай ПЕРЕД тем, как сказать «не умею»: если действие есть в CRM, ты можешь его '
        + 'выполнить через crm_call от имени этого пользователя. Только чтение каталога.',
      parameters: {
        type: 'object',
        properties: {
          module: {
            type: 'string',
            description: 'Модуль из оглавления: tasks, tenders, cash, docs, permits, telephony, ...'
          },
          query: {
            type: 'string',
            description: 'Поиск по всем модулям: «закрыть анализ», «пропуск», «счёт», «задачи»'
          },
          service: {
            type: 'boolean',
            description: 'true — показать и служебные адреса (выгрузки/рендеры); по умолчанию скрыты'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'crm_call',
      description: 'Выполнить действие CRM от имени ЭТОГО пользователя (тот же путь, что кнопка в интерфейсе). '
        + 'Сначала найди действие через crm_discover. Можно вызвать по id из каталога '
        + 'или напрямую по path (например "/api/tasks/42"). '
        + 'Права проверяет сама система: если у роли нет доступа, вернётся 403 — так и скажи РП, '
        + 'НЕ ищи обход через query_data. Необратимые действия (DELETE, удаление, массовые '
        + 'согласования, отправка наружу) — назови РП вслух до вызова. '
        + 'Любое изменение данных требует подтверждения РП. '
        + 'Ответ большой — вернётся усечённым с маркером: уточни фильтры или попроси выгрузку.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'id действия из crm_discover, например pm-duty.rp-review.finalize' },
          path: {
            type: 'string',
            description: 'Путь напрямую, если action нет в подсказке: "/api/tasks/42" или "/api/tasks/:id"'
          },
          method: {
            type: 'string',
            enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
            description: 'Метод для вызова по path (по умолчанию GET)'
          },
          params: {
            type: 'object',
            description: 'Параметры: id объекта, decision, reject_reason и другие из описания действия'
          },
          body: { type: 'object', description: 'Тело запроса для действий, меняющих данные' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'close_analysis',
      description: 'Закрыть анализ тендера (решение «подаём» или «не подаём») тем же PUT, '
        + 'что кнопка «Закрыть анализ» в модалке РП. Требует заполненного чек-листа. '
        + 'Заполняет reject_preset/reject_reason, мёржит report_json и после записи '
        + 'ПЕРЕЧИТЫВАЕТ карточку: возвращает analysis_finalized_at, decision, is_final. '
        + 'Если анализ не закрылся — скажет это прямо. Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          tender_id: { type: 'integer', description: 'ID тендера' },
          decision: { type: 'string', enum: ['submit', 'reject'], description: 'submit — подаём, reject — не подаём' },
          reject_preset: {
            type: 'string',
            enum: ['spec', 'deadline', 'nmc', 'resources', 'other'],
            description: 'Категория отказа (для reject): spec — не наша специализация, deadline — сроки, nmc — НМЦ/маржа, resources — нет ресурсов, other — другое'
          },
          reject_reason: { type: 'string', description: 'Причина отказа текстом (для reject)' },
          summary: { type: 'string', description: 'Краткая суть разбора (если ещё не сохранена)' },
          force: { type: 'boolean', description: 'ADMIN/HEAD_PM закрывает чужой финал — явное подтверждение перезаписи (override_as_admin). По умолчанию нет.' }
        },
        required: ['tender_id', 'decision']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_contract',
      description: 'Структурная сводка контракта адреса CRM по коду роута: какие поля читает '
        + 'тело запроса, какие обязательны, роли из requireRoles, коды ошибок и сообщения. '
        + 'ТОЛЬКО ЧТЕНИЕ кода для понимания логики; исходный код в ответ не попадает. '
        + 'Вызывай, когда не уверен, какие поля и в каком виде ждёт адрес перед crm_call.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'id действия из crm_discover' },
          path: { type: 'string', description: 'Или путь напрямую: /api/tenders/:id/rp-review' },
          method: { type: 'string', description: 'Метод (если path без шаблона), по умолчанию GET' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'crm_manifest_check',
      description: 'Самопроверка каталога: сверяет адреса манифеста с живым роутером Fastify '
        + 'и возвращает список пропавших путей. Вызывай редко, для диагностики «почему адрес не сработал».',
      parameters: {
        type: 'object',
        properties: {}
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'send_letter',
      description: "Создать письмо контрагенту на бланке и выдать исходящий номер. Сохраняется ЧЕРНОВИКОМ. Пишет в correspondence и doc_registry. Отправка — отдельным шагом. Сначала покажи текст РП, потом создавай. Для письма ОБС к счёту — make_obs_letter.",
      parameters: {
        type: 'object',
        properties: {
          tender_id: { type: 'integer', description: 'ID тендера — оттуда берутся адресат и ИНН' },
          pre_tender_id: { type: 'integer', description: 'ID заявки, если письмо по ней' },
          kind: {
            type: 'string',
            enum: ['official', 'plain', 'clarification', 'request', 'response',
              'notification', 'claim', 'warranty', 'cover', 'information', 'free'],
            description: 'Вид письма. official — официальное на бланке (по умолчанию), '
              + 'plain — простое без подписи и печати. Остальные — из справочника: '
              + 'clarification (пояснения к ценовому предложению), request (запрос), '
              + 'response (ответ на запрос), notification (уведомление), claim (претензия), '
              + 'warranty (гарантийное), cover (сопроводительное), information '
              + '(информационное), free (без заголовка). Заголовок вида печатается '
              + 'на бланке автоматически.'
          },
          subject: { type: 'string', description: 'Тема письма' },
          body: { type: 'string', description: 'Текст письма; пустая строка разделяет абзацы' },
          to_email: { type: 'string', description: 'E-mail получателя, если его нет в карточке' },
          to_name: { type: 'string', description: 'ФИО или должность адресата' },
          signature_on: {
            type: 'boolean',
            description: 'Печать подписи директора. По умолчанию включена у официальных видов'
          },
          stamp_on: {
            type: 'boolean',
            description: 'Печать печати организации. По умолчанию включена у официальных видов'
          },
          send_email: {
            type: 'boolean',
            description: 'Сразу отправить на e-mail получателя. Без этого письмо остаётся '
              + 'черновиком и отправляется кнопкой в композере'
          }
        },
        required: ['subject', 'body']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'make_obs_letter',
      description: "Письмо ОБС (основание платежа через отдельный банковский счёт). "
        + "ТРИ режима: mode=invoice (по умолчанию) — нужен invoice_doc_id, суммы берутся "
        + "из счёта; mode=template — по образцу сотрудника (template_text + fields), "
        + "структура сохраняется; mode=free — с нуля (body), когда сотрудник сказал "
        + "«сделай письмо ОБС, внеси вот это». Режимы template и free не требуют счёта "
        + "и не проверяют лимит субподряда. Возвращает Word и PDF — файлы приходят в чат. "
        + "Требует подтверждения.",
      parameters: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            enum: ['invoice', 'template', 'free'],
            description: 'invoice — к счёту; template — по образцу; free — с нуля'
          },
          template_text: {
            type: 'string',
            description: 'Образец письма для mode=template. Плейсхолдеры {{поле}} или [поле]'
          },
          fields: {
            type: 'object',
            description: 'Подстановки для mode=template: {"контрагент": "...", "сумма": "..."}'
          },
          body: {
            type: 'string',
            description: 'Текст письма для mode=free (или готовый текст вместо шаблона)'
          },
          counterparty: { type: 'string', description: 'Контрагент для template/free' },
          invoice_doc_id: {
            type: 'integer',
            description: 'ID счёта в doc_registry (не payment_invoices). Найди через get_invoices.'
          },
          invoice_number: { type: 'string', description: 'Номер счёта, если он не проставлен в карточке' },
          invoice_date: { type: 'string', description: 'Дата счёта, ГГГГ-ММ-ДД' },
          amount_gross: { type: 'number', description: 'Сумма с НДС. По умолчанию — из счёта' },
          vat_rate: { type: 'number', description: 'Ставка НДС в процентах (22). По умолчанию — из счёта' },
          vat_amount: { type: 'number', description: 'Сумма НДС, если известна точно' },
          items: {
            type: 'array',
            items: { type: 'string' },
            description: 'Перечень работ/услуг строками. По умолчанию — из счёта'
          },
          subcontract_id: {
            type: 'integer',
            description: 'Договор субподряда. Менять может только бухгалтерия/админ — иначе берётся из счёта'
          },
          obs_account_id: { type: 'integer', description: 'ОБС-счёт. По умолчанию — из счёта' },
          letter_date: { type: 'string', description: 'Дата письма, ГГГГ-ММ-ДД. По умолчанию — сегодня' },
          recalc: {
            type: 'boolean',
            description: 'Пересоздать, если письмо уже есть, и занять новый исходящий номер'
          }
        },
        required: ['invoice_doc_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_forms',
      description: 'Найти формы (Word/Excel) в документах тендера: заявка на участие, анкета, согласие, ценовое предложение. Вызывай, когда РП говорит «в тендере есть формы». Только чтение — ничего не пишет.',
      parameters: {
        type: 'object',
        properties: {
          tender_id: { type: 'integer', description: 'ID тендера' }
        },
        required: ['tender_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'analyze_form',
      description: 'Разобрать форму: какие поля есть и что заполнится автоматически. Вызывай ПЕРЕД fill_form, чтобы показать РП разбор и спросить подтверждение. Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          document_id: { type: 'integer', description: 'ID документа из карточки тендера' },
          file_path: { type: 'string', description: 'Путь внутри uploads/, если документ не из карточки' },
          tender_id: { type: 'integer', description: 'ID тендера — источник данных для подстановки' }
        },
        required: ['tender_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'fill_form',
      description: 'Заполнить форму (docx/xlsx) данными тендера и нашими реквизитами, сохранить в карточку. Вызывай, когда РП говорит «заполни анкету», «заполни форму заявки», «подставь реквизиты в эту форму». Требует подтверждения РП. Пустые поля остаются пустыми — значения не выдумываются. Для .doc/.xls — честный отказ.',
      parameters: {
        type: 'object',
        properties: {
          document_id: { type: 'integer', description: 'ID документа-формы из карточки тендера' },
          file_path: { type: 'string', description: 'Путь внутри uploads/, если документ не из карточки' },
          tender_id: { type: 'integer', description: 'ID тендера — источник данных' },
          mapping: {
            type: 'object',
            description: 'Ручное сопоставление: подпись поля или путь данных → значение. Переопределяет автоподстановку'
          },
          auto: { type: 'boolean', description: 'Заполнять автоматически всё, что удалось распознать (по умолчанию да)' },
          attach_to: {
            type: 'string',
            enum: ['tender', 'pre_tender'],
            description: 'Куда положить результат (по умолчанию tender)'
          },
          pre_tender_id: {
            type: 'integer',
            description: 'ID заявки — обязателен при attach_to=pre_tender'
          },
          output_name: { type: 'string', description: 'Имя готового файла; по умолчанию исходное + «_заполненная»' }
        },
        required: ['tender_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'attach_filled_form',
      description: 'Приложить готовый файл формы к карточке тендера или заявки. Вызывай, когда РП говорит «положи заполненную форму в карточку», «приложи анкету к тендеру». Файл уже должен лежать в uploads/. Требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Путь внутри uploads/, например uploads/tender_docs/123/anketa_заполненная.xlsx' },
          tender_id: { type: 'integer', description: 'ID тендера' },
          pre_tender_id: { type: 'integer', description: 'ID заявки' },
          output_name: { type: 'string', description: 'Имя файла, как его увидит РП' }
        },
        required: ['file_path']
      }
    }
  },
  // ═════════════════════════════════════════════════════════════════════════
  // ФАЙЛЫ АГЕНТА — как в Cursor (этап 0л, 23.11.2026)
  // ═════════════════════════════════════════════════════════════════════════
  // Рабочая папка агента: agent_files/{user_id}/. Выход за неё запрещён любым
  // способом (../, абсолютный путь, симлинк, смена uid). Эти девять
  // инструментов — то, чего не хватало для «сохрани в файл», «сделай Excel»,
  // «приложи к тендеру».
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'Что лежит в рабочей папке агента. Вызывай, когда РП говорит «покажи файлы», «что в папке», или перед созданием файла, чтобы не перезаписать существующий. Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Папка внутри рабочей папки. Пусто — корень.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'glob',
      description: 'Найти файлы в рабочей папке агента по маске: «*.xlsx», «**/*.docx», «отчёт*». Вызывай на «найди все файлы за ноябрь», «где мои отчёты». Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Маска: * — в пределах папки, ** — любая глубина' },
          path: { type: 'string', description: 'Где искать. Пусто — вся рабочая папка.' }
        },
        required: ['pattern']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Поиск текста в файлах рабочей папки (txt, csv, md, json, html, xml, log, svg). Вызывай на «найди в файлах слово Азот». В xlsx/docx/pdf так не ищется — их читают через read_agent_file. Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Текст или регулярное выражение' },
          path: { type: 'string', description: 'Где искать. Пусто — вся рабочая папка.' }
        },
        required: ['pattern']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_agent_file',
      description: 'Прочитать файл из рабочей папки агента. Вызывай, когда РП говорит «покажи, что в файле», «прочитай отчёт, который ты создал». Текстовые — содержимым; xlsx — значениями с АДРЕСАМИ ячеек (A1, B2), формулами =… и датами dd.mm.yyyy (параметры sheet/range/limit), чтобы потом править через edit_agent_file(cells/range); docx/pdf — только сведения (создан, размер), их надо прикладывать к карточке. Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Путь файла внутри рабочей папки' },
          lines: { type: 'integer', description: 'Сколько строк показать (по умолчанию 400)' },
          sheet: { type: 'string', description: 'Для xlsx: имя листа' },
          range: { type: 'string', description: 'Для xlsx: диапазон вида A1:D50' },
          limit: { type: 'integer', description: 'Для xlsx: сколько строк показать (по умолчанию 200)' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_agent_file',
      description: 'Создать файл в рабочей папке агента: txt, csv, md, json, html, xml, xlsx, docx, pdf. Обязательно укажи path (или name/filename). Для Excel передавай rows (массив массивов) — получится настоящая таблица с шапкой и автошириной. Вызывай на «сохрани в файл», «сделай Excel». НЕ используй как замену make_excel для сметы/ДВ/МТР: после отказа make_excel нельзя выдавать свой xlsx за смету CRM. Требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Имя файла, например «отчёт.xlsx» или «тендеры/2026.md»' },
          name: { type: 'string', description: 'Алиас path, если path забыли' },
          filename: { type: 'string', description: 'Алиас path, если path забыли' },
          content: { type: 'string', description: 'Содержимое для текстовых форматов' },
          rows: {
            type: 'array',
            description: 'Для xlsx: массив строк таблицы. Первая строка — заголовки.',
            items: { type: 'array', items: {} }
          },
          sheet: { type: 'string', description: 'Имя листа для xlsx' },
          overwrite: { type: 'boolean', description: 'Заменить существующий файл' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_agent_file',
      description: 'Изменить файл в рабочей папке. Текст: заменить текст (find+replace) или дописать в конец (append). '
        + 'Excel (.xlsx): записать несколько ячеек (cells=[{cell:"B5", value:250}]), диапазон (range="A1:C3" + values=[[...]]), '
        + 'одну ячейку (cell+replace) или заменить текст по листу (find+replace); строки с «=» — формулы, null/"" — очистить; '
        + 'стили, формулы и ширины сохраняются, перед правкой .bak. Сначала прочитай адреса: read_agent_file(path). '
        + 'Вызывай на «поправь в файле цену», «допиши в отчёт». Требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Путь файла' },
          find: { type: 'string', description: 'Что заменить (текст или текст в xlsx)' },
          replace: { type: 'string', description: 'На что заменить' },
          all: { type: 'boolean', description: 'Заменить все вхождения, а не первое' },
          append: { type: 'string', description: 'Дописать в конец' },
          cells: {
            type: 'array',
            description: 'Для xlsx: несколько ячеек [{cell:"B5", value:250}, {cell:"C5", value:"=B5*2"}]',
            items: {
              type: 'object',
              properties: {
                cell: { type: 'string', description: 'Адрес, например B5' },
                value: { description: 'Число, строка, формула «=…» или null (очистить)' }
              }
            }
          },
          range: { type: 'string', description: 'Для xlsx: диапазон вида A1:C3 (вместе с values)' },
          values: {
            type: 'array',
            description: 'Для xlsx: 2D-массив значений для range (строки × колонки)',
            items: { type: 'array', items: {} }
          },
          sheet: { type: 'string', description: 'Для xlsx: имя листа (по умолчанию первый)' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'delete_agent_file',
      description: 'Удалить файл или папку из рабочей папки агента. Вызывай, когда РП говорит «убери этот файл», «удали старый отчёт». Файл уходит В КОРЗИНУ, не насовсем — восстановить можно на сервере. Требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Путь файла или папки' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'move_agent_file',
      description: 'Переименовать или переместить файл в рабочей папке агента. Вызывай на «переименуй отчёт», «положи в папку тендеры». Требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'Откуда' },
          to: { type: 'string', description: 'Куда' }
        },
        required: ['from', 'to']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'make_report_any',
      description: 'Произвольный отчёт по данным CRM: Excel или Word, до 5000 строк, '
        + 'с подытогами и группировкой. Вызывай, когда просят «отчёт по тендерам за полгода», '
        + '«сводка по заказчикам», «список выигранных с суммами». Если строки уже в БД и их '
        + 'много — лучше export_query_xlsx(sql=…): он не требует передавать rows через чат. '
        + 'make_report_any — когда rows уже есть у тебя (маленькая выборка) или нужна '
        + 'группировка/подытоги. Доступен всем: роль без полного доступа — только СВОИ '
        + 'объекты. Отчёт по всей базе (all_objects) — только руководству.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Название отчёта, как его увидит РП' },
          all_objects: {
            type: 'boolean',
            description: 'Отчёт по ВСЕЙ базе. Для РП запрещён — вернётся отказ с объяснением'
          },
          columns: {
            type: 'array',
            description: 'Колонки: [{key, label, width}]. key — имя поля в строках, label — заголовок',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                label: { type: 'string' },
                width: { type: 'integer' }
              },
              required: ['key', 'label']
            }
          },
          rows: {
            type: 'array',
            description: 'Строки отчёта: массив массивов в порядке колонок. '
              + 'ВАЖНО для прав: у РП отчёт проверяется на принадлежность, поэтому '
              + 'если строки — расходы/начисления/платежи, добавляй в объект строки '
              + 'поля work_id или tender_id (числом). Без них строка считается '
              + 'чужой и будет вырезана. Пример: '
              + '{"work_id": 11, "cells": ["01.04.2026", "материалы", 10000]} '
              + 'или просто массив с колонкой work_id в columns.',
            items: { type: 'array', items: {} }
          },
          group_by: { type: 'string', description: 'Колонка для группировки (подытоги по группам)' },
          totals: {
            type: 'array',
            items: { type: 'string' },
            description: 'Колонки, по которым нужен ИТОГ (живые формулы SUBTOTAL в Excel)'
          },
          format: { type: 'string', enum: ['xlsx', 'docx'], description: 'xlsx (по умолчанию) или docx' },
          sheet: { type: 'string', description: 'Имя листа для Excel' },
          path: { type: 'string', description: 'Имя файла в рабочей папке; по умолчанию из названия' }
        },
        required: ['title', 'columns', 'rows']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'add_position',
      description: 'Добавить позицию в ведомость объёмов (ДВ). Вызывай, когда РП говорит '
        + '«добавь аппарат», «у нас ещё один теплообменник», «впиши позицию». '
        + 'Позиция появится в ДВ карточки анализа; её можно будет посчитать. Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' },
          name: { type: 'string', description: 'Наименование, например «Теплообменник Т-5»' },
          volume: { type: 'number', description: 'Объём работ' },
          unit: { type: 'string', description: 'Единица: м², шт, м³, труб' },
          category_code: { type: 'string', description: 'Код категории, если известен' },
          method_code: { type: 'string', description: 'Код метода очистки, если известен' },
          tubes: { type: 'integer', description: 'Количество трубок (для трубного пучка)' },
          dn_mm: { type: 'number', description: 'Диаметр, мм' },
          length_m: { type: 'number', description: 'Длина, м' },
          mh: { type: 'number', description: 'Часы по норме, если известны' }
        },
        required: ['name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'delete_position',
      description: 'Удалить позицию из ведомости объёмов. Вызывай на «убери позицию», '
        + '«этот аппарат не наш». НЕОБРАТИМО — требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' },
          position_id: { type: 'string', description: 'ID позиции: p1, p2 или номер с 1' }
        },
        required: ['position_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'delete_positions',
      description: 'Удалить НЕСКОЛЬКО позиций ведомости за один вызов — одна версия этапа, '
        + 'ОДНА карточка подтверждения. Обязательно используй на «удали все лишние», '
        + '«оставь только 23», «убери блок работ», «почисти ведомость». '
        + 'delete_position удаляет по одной и требует подтверждения на каждую — '
        + 'на 20 строках РП получит 20 карточек, поэтому одиночный вызов здесь НЕ годится.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' },
          position_ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'Что удалить: id (p3, p4-2) или номера строк («3», «4»). До 200.'
          },
          keep_position_ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'Альтернатива: удалить ВСЁ, КРОМЕ перечисленного. '
              + 'Для «оставь только эти 23» — перечисли 23 id/номера.'
          },
          keep_first_n: {
            type: 'integer',
            description: 'Альтернатива: оставить первые N строк по порядку, остальные удалить. '
              + 'Для «оставь только 23» без перечисления — keep_first_n: 23.'
          },
          dry_run: {
            type: 'boolean',
            description: 'true — только показать, что будет удалено, без записи'
          }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'set_positions',
      description: 'ЗАМЕНИТЬ ведомость объёмов целиком новым списком — одна версия этапа, '
        + 'одна карточка. Используй на «перезапиши ведомость», «собери ДВ по спецификации», '
        + '«в ведомости должно быть ровно эти 23 позиции». Старые позиции уходят, '
        + 'новые приходят с чистыми id (p1…pN). НЕОБРАТИМО — требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' },
          positions: {
            type: 'array',
            description: 'Новый состав ведомости. Максимум 200 строк.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Наименование (обязательно)' },
                volume: { type: 'number', description: 'Объём работ' },
                unit: { type: 'string', description: 'Единица: п.м, м², м³, шт, труб' },
                category_code: { type: 'string' },
                method_code: { type: 'string' },
                tubes: { type: 'integer' },
                dn_mm: { type: 'number' },
                length_m: { type: 'number' },
                mh: { type: 'number', description: 'Часы, если известны' },
                technology: { type: 'string' },
                tech_equip: { type: 'string' }
              },
              required: ['name']
            }
          },
          mode: {
            type: 'string',
            enum: ['replace', 'merge_by_name'],
            description: 'replace — полная замена (по умолчанию). merge_by_name — обновить '
              + 'совпадающие по имени, остальные добавить, лишние не трогать.'
          },
          dry_run: {
            type: 'boolean',
            description: 'true — показать, что изменится, без записи'
          }
        },
        required: ['positions']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'answer_gap',
      description: 'Закрыть пробел в данных анализа: ответить на вопрос или пропустить. '
        + 'Вызывай, когда РП говорит «объём 500 м²», «этого хватит», «пропусти этот вопрос». '
        + 'Пробел перестаёт блокировать просчёт. Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' },
          gap_id: { type: 'string', description: 'ID пробела из get_analysis' },
          answer: { type: 'string', description: 'Ответ РП на вопрос пробела' },
          waive: { type: 'boolean', description: 'Пропустить пробел, продолжить без него' }
        },
        required: ['gap_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_mtr',
      description: 'Изменить строку МТР (материально-технического обеспечения): наименование, '
        + 'количество, цену, единицу. Вызывай на «поставь цену 1000», «материала нужно 5». Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' },
          mtr_id: { type: 'string', description: 'ID строки МТР из get_analysis' },
          patch: {
            type: 'object',
            description: 'Что менять: {name?, qty?, price?, unit?}',
            properties: {
              name: { type: 'string' },
              qty: { type: 'number' },
              price: { type: 'number' },
              unit: { type: 'string' }
            }
          }
        },
        required: ['mtr_id', 'patch']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_plan',
      description: 'Изменить план работ: бригада, срок, смены, окно дат. Вызывай на '
        + '«поставь 2 бригады», «срок 30 дней», «начнём с 1 декабря». План пересчитывается. Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' },
          patch: {
            type: 'object',
            description: 'Что менять: {max_crews?, period_days?, shifts_per_day?, date_window?}',
            properties: {
              max_crews: { type: 'integer' },
              period_days: { type: 'integer' },
              shifts_per_day: { type: 'integer' },
              date_window: { type: 'string' }
            }
          }
        },
        required: ['patch']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'finalize_calc',
      description: 'Финализировать просчёт: зафиксировать смету и цену, после чего правки '
        + 'закрыты. Вызывай, когда РП говорит «всё верно, закрывай», «фиксируй цену». '
        + 'НЕОБРАТИМО — требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_estimate',
      description: 'Править строку сметы (просчёта): наименование, количество, цену. '
        + 'Вызывай на «в смете цена за единицу 5000», «добавь строку», «убери эту строку». Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' },
          action: {
            type: 'string',
            enum: ['patch', 'add', 'delete'],
            description: 'patch — правка строки, add — новая строка, delete — удалить'
          },
          row_index: { type: 'integer', description: 'Номер строки сметы (с 1) для patch/delete' },
          patch: {
            type: 'object',
            description: 'Для patch/add: {name?, qty?, price?, unit?}',
            properties: {
              name: { type: 'string' },
              qty: { type: 'number' },
              price: { type: 'number' },
              unit: { type: 'string' }
            }
          }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'remove_mtr',
      description: 'Удалить строку материала из МТР. Вызывай на «убери этот материал», '
        + '«он не нужен». Строка помечается removed_by_rp и не идёт в смету. Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' },
          mtr_id: { type: 'string', description: 'ID строки МТР' }
        },
        required: ['mtr_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'expert_norms',
      description: 'Подобрать нормы для позиций ДВ, где норма не посчитана: ищет в справочнике '
        + 'и предлагает экспертный черновик. Вызывай на «подбери нормы», «нет часов по позициям». '
        + 'КАК РАБОТАЕТ: для каждой позиции без часов или без категории ищет ставку в справочнике '
        + '(14 категорий, ~100 ставок: gdo/gmo/chem для труб, АВО, котлы, трубопроводы, ёмкости, '
        + 'пластинчатые, градирни, изоляция, сварка, монтаж, обследование). Если в справочнике '
        + 'есть — вернёт её как кандидата с `source: "catalog"`; если нет — экспертный черновик '
        + 'с `source: "expert"` (оценка по отработанному времени, помечена как черновик). '
        + 'Возвращает кандидатов с id — потом apply_expert_norm. Только чтение: ничего не '
        + 'записывает и подтверждения не требует. '
        + 'Если справочная ставка и экспертная расходятся — сначала предложи справочную и объясни '
        + 'разницу: справочник это норматив, эксперт это оценка.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' },
          limit: { type: 'integer', description: 'Сколько позиций обработать (1–20, по умолчанию 10)' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'apply_expert_norm',
      description: 'Применить экспертный черновик нормы: после него норма утверждена и идёт в расчёт. '
        + 'Вызывай после expert_norms, с выбранным rate_id. Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' },
          rate_id: { type: 'integer', description: 'ID нормы из ответа expert_norms' }
        },
        required: ['rate_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'request_docs',
      description: 'Запросить недостающие документы у ТО: письмо со списком того, что нужно. '
        + 'Вызывай на «запроси ТЗ», «нужна ведомость от заказчика». Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия анализа' },
          items: {
            type: 'array',
            items: { type: 'string' },
            description: 'Что запросить; по умолчанию — из пробелов анализа'
          },
          comment: { type: 'string', description: 'Комментарий для ТО' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cancel_analysis',
      description: 'Отменить идущий анализ. Вызывай на «останови анализ», «отмени разбор». '
        + 'Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия анализа' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'save_to_card',
      description: 'Записать разбор в карточку анализа тендера. '
        + 'Вызывай на «заполни карточку», «сохрани разбор», «запиши в карточку». '
        + 'kind=analysis — заполняет чек-лист карточки (объёмы, МТР, бригада, сроки, заезды) и возвращает ФАКТИЧЕСКОЕ число заполненных пунктов. '
        + 'kind=calc — кладёт смету файлом в карточку (только после закрытого анализа). kind=comment — заметка РП. '
        + 'ПЕРЕД вызовом: покажи в чате, ЧТО запишешь, и согласуй, если РП не сказал прямо «заполни карточку». '
        + 'Пробелы и предположения не записывай как ответы — они остаются вопросами. '
        + 'После вызова назови число пунктов ИЗ ОТВЕТА, не выдумывай. Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия' },
          kind: {
            type: 'string',
            enum: ['analysis', 'calc', 'comment'],
            description: 'analysis — отчёт по разбору, calc — смета, comment — заметка РП'
          },
          comment: { type: 'string', description: 'Текст заметки (для kind=comment)' }
        },
        required: ['kind']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'approve_all',
      description: 'Одобрить все позиции ведомости объёмов сразу — снимает метку «не проверено». '
        + 'Вызывай на «всё верно», «подтверди все позиции». Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия просчёта' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'verify_card_write',
      description: 'Проверить, что реально легло в карточку: сколько позиций, сколько МТР с ценой, '
        + 'бригада, заезды, чек-лист, стадия. ТОЛЬКО ЧТЕНИЕ — ничего не меняет. '
        + 'Вызывай ПОСЛЕ любой записи в карточку и перед отчётом РП: число берётся из базы, '
        + 'а не из ответа предыдущего вызова. Если проверка нашла проблемы — назови их, '
        + 'не говори «готово».',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия анализа/просчёта' },
          tender_id: { type: 'integer', description: 'Тендер — если session_uid неизвестен' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_crew',
      description: 'Изменить бригаду анализа: добавить или убрать роль, поменять число людей, смены, '
        + 'часы смены. Вызывай на «убери мастера», «добавь двух слесарей», «поставь 2 смены». '
        + 'Роли — из справочника (worker, master, itr, safety, driver и т. п.). '
        + 'reset=true возвращает автоподбор Мимира. Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия анализа' },
          roles: {
            type: 'array',
            description: 'Полный новый состав: [{role_code, count, shifts_per_day?}]',
            items: {
              type: 'object',
              properties: {
                role_code: { type: 'string', description: 'worker / master / itr / safety / driver' },
                count: { type: 'integer', description: 'Число людей (0 = убрать роль)' },
                shifts_per_day: { type: 'integer' }
              }
            }
          },
          shifts_per_day: { type: 'integer' },
          shift_hours: { type: 'number' },
          reset: { type: 'boolean', description: 'Вернуть автоподбор Мимира' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_visits',
      description: 'Изменить график заездов: задать периоды, убрать заезд, поменять режим '
        + '(visits — выездами, continuous — без перерыва) или число выездов. '
        + 'Вызывай на «сделай два заезда», «убери второй выезд», «работаем без перерыва». '
        + 'Пустой visits=[] убирает все заезды. Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия анализа' },
          visits: {
            type: 'array',
            description: 'Полный новый список: [{period_start, period_end, label?}]',
            items: {
              type: 'object',
              properties: {
                period_start: { type: 'string', description: '2027-03-01 или 01.03.2027' },
                period_end: { type: 'string' },
                label: { type: 'string' }
              }
            }
          },
          mode: { type: 'string', enum: ['visits', 'continuous'] },
          trip_count: { type: 'integer', description: 'Число выездов, если режим visits' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'set_checklist_answer',
      description: 'Поставить или поправить ответ в карточке анализа тендера. '
        + 'Вызывай на «ответь на q4 — работа плановая», «исправь бюджет», «запиши в чек-лист». '
        + 'Ответ помечается как ручной ответ РП и не перетирается автозаполнением. Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          tender_id: { type: 'integer', description: 'Тендер карточки' },
          question_id: { type: 'string', description: 'q1..q10, tech1..tech7, free1/free2' },
          answer: { type: 'string', description: 'Текст ответа' }
        },
        required: ['tender_id', 'question_id', 'answer']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'clear_checklist_answer',
      description: 'Убрать ответ из карточки анализа — пункт снова станет открытым вопросом. '
        + 'Вызывай на «убери этот ответ», «сбрось пункт q5». Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          tender_id: { type: 'integer' },
          question_id: { type: 'string' }
        },
        required: ['tender_id', 'question_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'undo_last',
      description: 'Откатить последнюю запись Мимира в карточку (одну, не всё). '
        + 'Вызывай на «верни как было», «отмени последнее», «я не то просил». '
        + 'Возвращает предыдущее состояние сессии и говорит, что именно откатил. Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия анализа/просчёта' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_call',
      description: 'Карточка звонка: кто звонил, когда, сколько длился, ТЕКСТ РАЗГОВОРА (транскрипт), '
        + 'краткое резюме ИИ, тональность, есть ли запись. ТОЛЬКО ЧТЕНИЕ. '
        + 'Вызывай на «о чём говорили», «что сказал клиент», «покажи расшифровку звонка», '
        + '«последние звонки по клиенту». Сам файл записи — send_file(source=call).',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'ID звонка' },
          phone: { type: 'string', description: 'Номер телефона — найти звонки по нему' },
          limit: { type: 'integer', description: 'Сколько звонков (по умолчанию 10)' },
          with_transcript: { type: 'boolean', description: 'Только те, где есть расшифровка' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_chat',
      description: 'Переписка внутри CRM: сообщения в чатах, кто что писал, когда, вложения. '
        + 'ТОЛЬКО ЧТЕНИЕ. Вызывай на «что писали в чате», «покажи переписку», '
        + '«о чём договаривались в чате по заявке».',
      parameters: {
        type: 'object',
        properties: {
          chat_id: { type: 'integer', description: 'ID чата' },
          query: { type: 'string', description: 'Поиск по тексту сообщений' },
          limit: { type: 'integer' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_email',
      description: 'Почта: письма (тема, от кого, дата, текст) и вложения. ТОЛЬКО ЧТЕНИЕ. '
        + 'Вызывай на «покажи письмо», «что писали поставщику», «найди письмо со счётом», '
        + '«пришли вложение из письма» (сам файл — send_file(source=email_attachment)).',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'ID письма' },
          query: { type: 'string', description: 'Поиск по теме или адресу' },
          with_attachments: { type: 'boolean', description: 'Только письма с вложениями' },
          limit: { type: 'integer' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_payments',
      description: 'Платежи и счета: сумма, статус, согласование, реквизиты, номер и дата платёжного поручения, '
        + 'есть ли файл счёта и файл платёжки. ТОЛЬКО ЧТЕНИЕ. '
        + 'Вызывай на «покажи платёж», «что оплачено», «нужна платёжка по счёту», '
        + '«сколько заплатили поставщику». Для самого файла — send_file(source=payment_invoice).',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'ID платежа' },
          supplier: { type: 'string', description: 'Фильтр по имени поставщика' },
          status: { type: 'string', enum: ['draft', 'pending_payment', 'awaiting_dir', 'paid', 'rejected'] },
          without_pp: { type: 'boolean', description: 'true — только оплаченные без файла платёжки' },
          limit: { type: 'integer', description: 'Сколько показать (по умолчанию 20)' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_cash',
      description: 'Касса: остатки у держателей, движения, корректировки. ТОЛЬКО ЧТЕНИЕ. '
        + 'Вызывай на «сколько в кассе», «у кого деньги», «движение по кассе», «остаток у держателя».',
      parameters: {
        type: 'object',
        properties: {
          holder: { type: 'string', description: 'Фильтр по имени держателя' },
          limit: { type: 'integer', description: 'Сколько показать (по умолчанию 20)' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_approvals',
      description: 'Что ждёт согласования: заявки на оплату по статусам, доступы к документам, '
        + 'отпуска, эскалации. ТОЛЬКО ЧТЕНИЕ. Вызывай на «что на согласовании», «что висит», '
        + '«кто ждёт директора».',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['payments', 'documents', 'vacations', 'all'],
            description: 'Что смотреть (по умолчанию all)'
          },
          limit: { type: 'integer' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'Показать, какие файлы вообще есть в системе: папки uploads/ с числом файлов и размером, '
        + 'плюс сводка по источникам (сканы счетов, платёжки, документы, вложения писем). '
        + 'ТОЛЬКО ЧТЕНИЕ. Вызывай на «какие у нас есть файлы», «что лежит по счёту», '
        + 'прежде чем сказать «файла нет» — возможно, он просто в другой папке.',
      parameters: {
        type: 'object',
        properties: {
          folder: { type: 'string', description: 'Конкретная папка внутри uploads/, например payment-invoices' },
          limit: { type: 'integer', description: 'Сколько файлов показать в папке (по умолчанию 30)' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'send_file',
      description: 'Отдать в чат ЛЮБОЙ существующий файл — даже не созданный тобой: '
        + 'скан счёта, платёжное поручение, документ тендера, вложение письма, запись разговора. '
        + 'Вызывай на «пришли счёт», «покажи платёжку», «прикрепи файл», «скинь скан». '
        + 'Никогда не отвечай «нет доступа» — сначала поищи файл этим инструментом. '
        + 'Если файла нет в системе — скажи прямо, что проверил и чего не нашёл.',
      parameters: {
        type: 'object',
        properties: {
          source: {
            type: 'string',
            enum: ['payment_invoice', 'document', 'doc_registry', 'email_attachment', 'call', 'upload_path', 'agent_file', 'shared_drive'],
            description: 'Откуда взять файл'
          },
          id: { type: 'integer', description: 'ID записи в источнике (счёт, документ, вложение)' },
          path: { type: 'string', description: 'Путь внутри uploads/ или agent_files/ (для source=upload_path/agent_file) либо путь в общей папке (для source=shared_drive)' },
          payment_id: { type: 'integer', description: 'ID платежа — удобнее id для source=payment_invoice' },
          which: {
            type: 'string',
            enum: ['invoice', 'pp'],
            description: 'Для payment_invoice: invoice — скан счёта, pp — платёжное поручение'
          }
        },
        required: ['source']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'card_fields',
      description: 'Показать поля карточки анализа тендера: что есть, какие обязательные, '
        + 'какие уже заполнены, а какие пустые. ТОЛЬКО ЧТЕНИЕ. '
        + 'Вызывай ПЕРЕД заполнением карточки и перед вопросом РП «чего не хватает»: '
        + 'не выдумывай структуру полей и не заполняй необязательные «на всякий случай».',
      parameters: {
        type: 'object',
        properties: {
          tender_id: { type: 'integer', description: 'Тендер, чью карточку смотрим' }
        },
        required: ['tender_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'refine_file',
      description: 'Дозаполнить ведомость уточнением РП: текст дописывается в ТЗ сессии. '
        + 'Вызывай на «добавь в ТЗ, что трубок 400», «вот ещё данные». После этого для '
        + 'пересборки нужен run_analysis. Подтверждения не требует.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия анализа' },
          message: { type: 'string', description: 'Текст уточнения от РП' },
          files: {
            type: 'array',
            description: 'Файлы с уже распознанным текстом: [{name, text}]',
            items: {
              type: 'object',
              properties: { name: { type: 'string' }, text: { type: 'string' } }
            }
          }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'reset_stage',
      description: 'Сбросить сессию на указанный этап, ОЧИСТИВ состояние (позиции, пробелы, смета). '
        + 'Вызывай на «начни анализ заново», «сотри и переделай». НЕОБРАТИМО — требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия' },
          to: { type: 'string', description: 'На какой этап: intake, read, clarify, dv, tech, decision, calc_plan, calc_smeta' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'delete_session',
      description: 'Убрать сессию из работы (пометить брошенной). Вызывай на «закрой сессию», '
        + '«это больше не нужно». Данные сохраняются — на сессию ссылаются документы. Требует подтверждения.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string', description: 'Сессия' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'attach_agent_file',
      description: 'Приложить файл из рабочей папки агента к карточке тендера или заявки — РП увидит его в документах. Вызывай на «приложи к тендеру», «положи в карточку». Требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Путь файла в рабочей папке' },
          tender_id: { type: 'integer', description: 'ID тендера' },
          pre_tender_id: { type: 'integer', description: 'ID заявки' }
        },
        required: ['path']
      }
    }
  },
  // ── Пакет I: допуска / готовность / звонки (03.12.2026) ────────────────
  {
    type: 'function',
    function: {
      name: 'get_permits',
      description: 'Допуска бригады и наряды-допуски (НД) по работе или тендеру: '
        + 'требования work_permit_requirements, действующие employee_permits у '
        + 'закреплённых, заявки permit_applications по людям бригады, список '
        + 'nd_permits. Вызывай ПЕРЕД выездом / «какие допуска», «есть ли НД», '
        + '«что с разрешениями на объекте».',
      parameters: {
        type: 'object',
        properties: {
          work_id: { type: 'integer', description: 'ID работы' },
          tender_id: { type: 'integer', description: 'ID тендера — найдёт работу' },
          employee_id: { type: 'integer', description: 'Только по этому сотруднику' },
          limit: { type: 'integer', description: 'Сколько строк допусков, до 100' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'check_crew_ready',
      description: 'Готовность бригады к выезду: обязательные допуска (compliance), '
        + 'readiness_status людей, открытые наряды-допуски. Вызывай ПЕРЕД '
        + 'выездом / «можно ли ехать», «бригада готова», «кто не готов».',
      parameters: {
        type: 'object',
        properties: {
          work_id: { type: 'integer', description: 'ID работы' },
          tender_id: { type: 'integer', description: 'ID тендера — найдёт работу' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_call_summary',
      description: 'Сводка звонков из call_history по ИНН клиента или заказчику '
        + 'работы/тендера: дата, направление, длительность, тема (ai_summary), '
        + 'итог. Вызывай ПЕРЕД ответом клиенту / «что говорили по телефону», '
        + '«были ли звонки», «кратко по звонкам».',
      parameters: {
        type: 'object',
        properties: {
          client_inn: { type: 'string', description: 'ИНН клиента' },
          work_id: { type: 'integer', description: 'Взять customer_inn работы' },
          tender_id: { type: 'integer', description: 'Взять customer_inn тендера' },
          limit: { type: 'integer', description: 'Сколько звонков, до 30 (по умолчанию 10)' }
        }
      }
    }
  },
  // ── Пакет J: склад WRITE (03.12.2026) ──────────────────────────────────
  {
    type: 'function',
    function: {
      name: 'reserve_stock',
      description: 'Зарезервировать МТР на складе под работу (stock.reserved_qty + '
        + 'stock_reservations). Вызывай на «зарезервируй перчатки на работу», '
        + '«отложи со склада». Требует подтверждения РП. product_id — из '
        + 'search_products / get_stock.',
      parameters: {
        type: 'object',
        properties: {
          product_id: { type: 'integer', description: 'ID товара' },
          qty: { type: 'number', description: 'Количество > 0' },
          work_id: { type: 'integer', description: 'ID работы, под которую резерв' },
          warehouse_id: { type: 'integer', description: 'Склад; без него — главный' },
          location_id: { type: 'integer', description: 'Ячейка, необязательно' },
          notes: { type: 'string', description: 'Комментарий к резерву' }
        },
        required: ['product_id', 'qty', 'work_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'issue_stock',
      description: 'Выдать МТР со склада на работу (расход stock + stock_movements '
        + 'issue). Вызывай на «выдай со склада», «спиши расходники на объект». '
        + 'Требует подтверждения РП. Не опускает остаток ниже резерва.',
      parameters: {
        type: 'object',
        properties: {
          product_id: { type: 'integer', description: 'ID товара' },
          qty: { type: 'number', description: 'Количество > 0' },
          work_id: { type: 'integer', description: 'ID работы (ref_id движения)' },
          warehouse_id: { type: 'integer', description: 'Склад; без него — главный' },
          location_id: { type: 'integer', description: 'Ячейка, необязательно' },
          unit: { type: 'string', description: 'Единица, по умолчанию шт' },
          reason: { type: 'string', description: 'Причина выдачи' }
        },
        required: ['product_id', 'qty', 'work_id']
      }
    }
  },
  // ── Глубокий анализ L1/L2/L3 (18.12.2026) ──────────────────────────────
  // Внутренняя память исследования: без подтверждения РП, не WRITE.
  {
    type: 'function',
    function: {
      name: 'research_plan',
      description: 'Завести или обновить план глубокого анализа (L3): цель и чек-лист. '
        + 'Вызывай ПЕРВЫМ на «проанализируй», «изучи», «сравни», «стоит ли». '
        + 'Без этого на L3 отвечать нельзя. Подтверждения не требует.',
      parameters: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'Цель исследования одной фразой' },
          level: { type: 'string', enum: ['L2', 'L3'], description: 'Уровень (по умолчанию L3)' },
          checklist: {
            type: 'array',
            description: 'Пункты чек-листа; если не передан — стандартный плейбук',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' }
              }
            }
          }
        },
        required: ['goal']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'research_note',
      description: 'Записать заметку в конспект анализа: что нашли, откуда, цифры. '
        + 'Вызывай после каждого важного блока на L3, чтобы не забыть. '
        + 'Подтверждения не требует.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Текст заметки' },
          source: { type: 'string', description: 'Источник: инструмент, файл, id объекта' },
          checklist_id: { type: 'string', description: 'Закрыть пункт чек-листа: id пункта (docs, volumes, customer, market, risks, verdict) — не номер строки' },
          done: { type: 'boolean', description: 'Пометить пункт выполненным (с checklist_id)' },
          skipped: { type: 'boolean', description: 'Пометить пункт пропущенным' },
          numbers: { description: 'Ключевые числа из этой находки (любой JSON)' }
        },
        required: ['text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'research_status',
      description: 'Показать чек-лист и заметки исследования. '
        + 'На L3 ОБЯЗАТЕЛЕН перед финальным ответом РП. Подтверждения не требует.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'research_finish',
      description: 'Закрыть исследование с итогами и вердиктом. '
        + 'Вызывай в конце L3 после research_status. Подтверждения не требует.',
      parameters: {
        type: 'object',
        properties: {
          verdict: { type: 'string', description: 'Краткий вердикт: проходим / не проходим / нужна маржа X%' },
          summary: { type: 'string', description: 'Итог в 2–5 предложениях' },
          gaps: { type: 'string', description: 'Что не удалось проверить' }
        },
        required: ['verdict']
      }
    }
  },
  // ── D-580 (WP10): глубокий интернет-ресёрч ────────────────────────────────
  {
    type: 'function',
    function: {
      name: 'web_search_multi',
      description: 'Батч-поиск в интернете (3–8 запросов параллельно) для глубокого ресёрча: '
        + 'возвращает СПИСОК источников {title,url,snippet,domain}, а не готовую сводку. '
        + 'Дальше читай нужные страницы через web_fetch. Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          queries: { type: 'array', items: { type: 'string' }, description: '3–8 поисковых запросов' },
          max_results: { type: 'integer', description: 'Результатов на запрос (3–15, по умолчанию 8)' },
          limit: { type: 'integer', description: 'Сколько источников вернуть всего (по умолчанию 30)' }
        },
        required: ['queries']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Реально прочитать веб-страницу или PDF по URL и вернуть текст/заголовок/ссылки/таблицы. '
        + 'Соблюдает robots.txt, лимит размера, SSRF-guard. Только чтение. Используй после web_search_multi.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'http/https URL страницы или PDF' },
          max_chars: { type: 'integer', description: 'Сколько символов текста вернуть (по умолчанию 20000)' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'start_research',
      description: 'Запустить фоновое задание глубокого ресёрча (20–30 мин, десятки источников, '
        + 'закрытые+открытые источники, отчёт с источниками). Для закупки/поставщиков/цен/рынка. Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: 'Тема/цель ресёрча' },
          time_budget_sec: { type: 'integer', description: 'Горизонт в секундах (600–3600, по умолчанию 1800)' },
          max_sources: { type: 'integer', description: 'Максимум источников (10–80, по умолчанию 50)' }
        },
        required: ['topic']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'research_job_status',
      description: 'Статус/прогресс задания глубокого ресёрча (фаза, источники, отчёт). Только чтение.',
      parameters: {
        type: 'object',
        properties: { job_id: { type: 'integer', description: 'id задания' } },
        required: ['job_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cancel_research',
      description: 'Отменить задание глубокого ресёрча. Только чтение/управление заданием.',
      parameters: {
        type: 'object',
        properties: { job_id: { type: 'integer', description: 'id задания' } },
        required: ['job_id']
      }
    }
  },
  // ── D-580 (WP8): субагенты Мимира (изолированный контекст, только чтение) ──
  {
    type: 'function',
    function: {
      name: 'spawn_agent',
      description: 'Запустить агента-помощника с изолированным контекстом и только read-инструментами '
        + '(researcher/reader/cross-checker/pricer/analyst/saga/web-scout/registries + ad hoc). '
        + 'Делегируй часть сложной задачи (поиск/чтение/проверку/цены) и продолжай сам; потом wait_agent. '
        + 'Агент НЕ видит историю чата — передай context (вопрос, id объекта, ключевые цифры).',
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', description: 'Тип агента (researcher/reader/cross-checker/pricer/analyst/saga/web-scout/registries)' },
          goal: { type: 'string', description: 'Задача агенту (что найти/проверить/прочитать)' },
          instructions: { type: 'string', description: 'Доп. инструкции' },
          context: { type: 'string', description: 'Что дать агенту из родителя: id объекта, вопрос, цифры/фрагменты' },
          model: { type: 'string', description: 'Модель (по умолчанию быстрая)' },
          allowed_tools: { type: 'array', items: { type: 'string' }, description: 'Для ad hoc: белый список read-инструментов' }
        },
        required: ['goal']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'wait_agent',
      description: 'Дождаться завершения субагента(ов) и вернуть их summary/facts/sources/gaps. Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'integer' }, description: 'id агентов' },
          timeout_ms: { type: 'integer', description: 'Сколько ждать (по умолчанию 60000)' }
        },
        required: ['ids']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'send_to_agent',
      description: 'Отправить уточнение работающему субагенту (вклинится на следующем шаге). Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'id агента' },
          message: { type: 'string', description: 'Уточнение' }
        },
        required: ['id', 'message']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_agents',
      description: 'Список субагентов текущей беседы (статусы, результаты). Только чтение.',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', description: 'Сколько вернуть (по умолчанию 20)' } }
      }
    }
  },
  // ── D-580 (WP7): личная память пользователя между чатами ─────────────────
  {
    type: 'function',
    function: {
      name: 'remember',
      description: 'Запомнить устойчивый факт/предпочтение/правило пользователя между чатами '
        + '(D-580, WP7). Вызывай на «запомни, что…». НЕ пиши разовые цифры/статусы тендеров '
        + 'и секреты. scope=object — заметка для текущего объекта (tender-2272), user — личная (везде). Только своя память.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Короткий факт (до 600 символов)' },
          kind: { type: 'string', enum: ['preference', 'rule', 'fact'], description: 'Вид записи' },
          scope: { type: 'string', enum: ['user', 'object'], description: 'Где помнить (по умолчанию user)' }
        },
        required: ['text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'recall_memory',
      description: 'Найти в личной памяти пользователя факты по запросу (или всё, если запрос пуст). Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Слова для поиска' },
          scope: { type: 'string', enum: ['user', 'object'], description: 'Фильтр области' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'forget',
      description: 'Забыть факт из личной памяти пользователя по id (по просьбе «забудь…»). Только своя память.',
      parameters: {
        type: 'object',
        properties: {
          memory_id: { type: 'integer', description: 'id записи из recall_memory' }
        },
        required: ['memory_id']
      }
    }
  },
  // ── D-580 (WP3-3.2): сотрудники по ФИО для голоса и чата ─────────────────
  {
    type: 'function',
    function: {
      name: 'search_employees',
      description: 'Найти сотрудника по ФИО или должности (D-580, WP3). Возвращает до 10 человек '
        + 'с ФИО, должностью и id. В ответе РП называй ФИО, а не id. Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Фамилия/имя/отчество или должность (от 2 символов)' },
          limit: { type: 'integer', description: 'Сколько вернуть (1–10, по умолчанию 5)' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_employee',
      description: 'Карточка сотрудника по id: ФИО, должность, телефон, статус. Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'id сотрудника из search_employees' }
        },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_user_activity',
      description: 'Активность пользователя (входы/действия). Если источник не ведётся — честно '
        + 'скажи «данные об активности не ведутся», не выдумывай цифры. Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          user_id: { type: 'integer', description: 'id пользователя' }
        },
        required: ['user_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_office_schedule',
      description: 'Кто был в офисе / статусы графика офиса (staff_plan) и часы по СКУД '
        + '(office_hours_daily) за дату; по умолчанию — сегодня по МСК. Один вызов вместо '
        + 'describe_schema → query_data: на голосе укладывается в тайминг. Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: 'Дата YYYY-MM-DD; по умолчанию сегодня МСК. «Вчера» считай от даты МСК в промпте' },
          mode: { type: 'string', enum: ['board', 'hours', 'both'], description: 'board — кто где (статусы), hours — часы по СКУД, both — всё (по умолчанию)' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'calc_check',
      description: 'Посчитать и проверить арифметику (D-580, WP2-2.3): суммы строк/разделов/процентов/выражений '
        + 'в целых копейках. Режимы: '
        + '(1) mode="tender" — себестоимость тендера по блокам {personnel, current_costs, travel, transport, chemistry} '
        + 'и настройкам (ФОТ-налог 55%, накладные 15% от прямых, расходные 3% от прямых, непредвиденные 12% от прямых+накладных+расходных); '
        + '(2) mode="items" — суммы строк [{"name","qty","price"}] с проверкой qty*price и итога; '
        + '(3) mode="expr" — арифметическое выражение или список равенств вида "1200*350+15000=435000" для проверки. '
        + 'Никогда не считай итоги, проценты и НДС в голове — сначала calc_check, потом пиши цифры РП. Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['tender', 'items', 'expr'], description: 'Что считаем' },
          blocks: {
            type: 'object',
            description: 'mode=tender: {personnel, current_costs, travel, transport, chemistry} в рублях'
          },
          settings: {
            type: 'object',
            description: 'mode=tender: {fot_tax_pct, overhead_pct, consumables_pct, contingency_pct, vat_pct} — по умолчанию 55/15/3/12/20'
          },
          markup_multiplier: { type: 'number', description: 'mode=tender: наценка (×), минимум 2.0' },
          items: {
            type: 'array',
            description: 'mode=items: строки [{name?, qty, price}] (цена за единицу)',
            items: { type: 'object' }
          },
          expr: { type: 'string', description: 'mode=expr: выражение или равенства через ";" / перевод строки' },
          expected: { type: 'number', description: 'mode=expr: ожидаемый итог (если один)' }
        },
        required: ['mode']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'load_skill',
      description: 'Загрузить скил/правило Мимира по имени (себестоимость, 421/пр, мониторинг цен, verify-gate). '
        + 'Вызывай, когда тема совпала — не тащи все скилы сразу. Подтверждения не требует.',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Имя: tender-cost-calc, smeta-421-method, smeta-customer-requirements, '
              + 'smeta-fer-basis-index, smeta-price-monitoring, smeta-resource-template, verify-gate'
          }
        },
        required: ['name']
      }
    }
  },
  // ── Общая папка офиса (17.12.2026) ─────────────────────────────────────
  // Доступна ВСЕМ рабочим ролям (решение заказчика): чтение, запись и правка.
  // Хранится на файловом сервере офиса (\\192.168.22.10\WorkFolder) и
  // смонтирована в CRM как раздел «Общая папка».
  {
    type: 'function',
    function: {
      name: 'list_shared_drive',
      description: 'Показать содержимое общей папки офиса или найти файл по всему диску. '
        + 'Два режима: '
        + '(1) без query — листинг папки path (по умолчанию корень; например "ObshayaAsgard/Тендеры"); '
        + '(2) с query — поиск по именам файлов по ВСЕМУ диску (индекс, сотни тысяч файлов). '
        + 'Вызывай на «что лежит в общей папке», «найди договор в общей папке», '
        + '«есть ли ТЗ на шаре» — прежде чем говорить «файла нет». ТОЛЬКО ЧТЕНИЕ.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Папка внутри общей папки (пусто — корень)' },
          query: { type: 'string', description: 'Поиск по имени файла по всему диску (минимум 2 символа)' },
          ext: { type: 'string', description: 'Фильтр по расширению при поиске, например "pdf" или "docx,xlsx"' },
          scope: { type: 'string', description: 'Ограничить поиск папкой, например "ObshayaAsgard/Тендеры"' },
          limit: { type: 'integer', description: 'Сколько строк вернуть (по умолчанию 100 для листинга, 30 для поиска)' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_shared_file',
      description: 'Создать или перезаписать файл в общей папке офиса. '
        + 'Форматы: txt, csv, md, json, html, xml, log, xlsx, docx, pdf. '
        + 'Для xlsx передавай rows (массив строк, первая — заголовки) или content; '
        + 'для docx/pdf — content (текст); для любой замены байт-в-байт — base64. '
        + 'Существующий файл не затирается молча: нужен overwrite=true (кладут .bak). '
        + 'Вызывай на «сохрани отчёт в общую папку», «положи файл на шару». Требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Путь файла в общей папке, например "ObshayaAsgard/отчёты/итоги.xlsx"' },
          content: { type: 'string', description: 'Текстовое содержимое (для docx/pdf/xlsx — тоже)' },
          rows: {
            type: 'array',
            description: 'Для xlsx: массив строк таблицы, первая — заголовки',
            items: { type: 'array', items: {} }
          },
          sheet: { type: 'string', description: 'Имя листа для xlsx' },
          base64: { type: 'string', description: 'Готовые байты файла в base64 (точная замена)' },
          overwrite: { type: 'boolean', description: 'Перезаписать существующий файл (с копией .bak)' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_shared_file',
      description: 'Изменить файл в общей папке офиса (или, с source=upload_path, — xlsx из карточки/чата: копия в рабочей папке, оригинал не меняется). '
        + 'docx/xlsx — замена текста (find+replace), ячейки (cell+replace), несколько ячеек (cells=[{cell,value}]) или диапазон (range+values) с сохранением стилей; '
        + 'текст/CSV — find+replace, append или полная замена content; '
        + 'PDF — пересборка из content (текст) или замена байтов base64 (построчно PDF не правится). '
        + 'Перед правкой кладётся копия .bak. Вызывай на «поправь в файле на шаре», '
        + '«замени цену в договоре», «поправь присланный xlsx». Требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Путь файла в общей папке (или в uploads/ при source=upload_path)' },
          source: { type: 'string', enum: ['upload_path'], description: 'upload_path — править xlsx из карточки/чата (копия в рабочей папке, оригинал не меняется)' },
          document_id: { type: 'integer', description: 'При source=upload_path: id документа карточки (альтернатива path)' },
          output_name: { type: 'string', description: 'При source=upload_path: имя новой копии (по умолчанию <исходное>_правленый.xlsx)' },
          find: { type: 'string', description: 'Что заменить' },
          replace: { type: 'string', description: 'На что заменить' },
          all: { type: 'boolean', description: 'Заменить все вхождения, а не первое' },
          append: { type: 'string', description: 'Дописать в конец (текст)' },
          content: { type: 'string', description: 'Заменить содержимое целиком (текст/PDF)' },
          base64: { type: 'string', description: 'Заменить файл целиком готовыми байтами (PDF и др.)' },
          cell: { type: 'string', description: 'Ячейка для xlsx, например B5' },
          cells: {
            type: 'array',
            description: 'Для xlsx: несколько ячеек [{cell:"B5", value:250}, {cell:"C5", value:"=B5*2"}]',
            items: {
              type: 'object',
              properties: {
                cell: { type: 'string', description: 'Адрес, например B5' },
                value: { description: 'Число, строка, формула «=…» или null (очистить)' }
              }
            }
          },
          range: { type: 'string', description: 'Для xlsx: диапазон вида A1:C3 (вместе с values)' },
          values: {
            type: 'array',
            description: 'Для xlsx: 2D-массив значений для range',
            items: { type: 'array', items: {} }
          },
          sheet: { type: 'string', description: 'Лист для xlsx' }
        },
        required: ['path']
      }
    }
  },
  // ── ФСНБ / ФГИС ЦС (27.12.2026): проверка шифров и сметных цен ──────────
  {
    type: 'function',
    function: {
      name: 'fsnb_lookup',
      description: 'ФСНБ: проверка шифров ГЭСН/ФЕР и поиск норм. ОБЯЗАТЕЛЬНО проверяй шифры через этот инструмент и НЕ выдумывай их. '
        + 'action=search — поиск нормы по наименованию (например «разборка покрытий кровель»); '
        + 'rate_get — норма по шифру (work_code; укажи base_type: ГЭСН-2022 для ресурсного метода, ФЕР-2020 для базисно-индексного); '
        + 'resolve — устаревший/короткий шифр (напр. 58-3-1) → действующая редакция по наименованию; '
        + 'composition — состав ресурсов нормы (труд/машины/материалы); '
        + 'bases — какие базы загружены и их редакции. Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['search', 'rate_get', 'resolve', 'composition', 'bases'], description: 'Что сделать' },
          query: { type: 'string', description: 'Для search: наименование работы' },
          work_code: { type: 'string', description: 'Для rate_get/resolve/composition: шифр нормы (fer:12-01-004-04, ГЭСНм 15-04-002-01, 58-3-1)' },
          base_type: { type: 'string', description: 'Явная база: ГЭСН-2022, ГЭСНр-2022, ГЭСНм-2022, ФЕР-2020, ФЕРм-2020 и т.д.' },
          limit: { type: 'integer', description: 'Для search: сколько результатов (до 20)' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'fsnb_index_get',
      description: 'Индексы и сметные цены ФГИС ЦС (Минстрой России): сметная цена = base_price × index_value. '
        + 'action=meta — ценовые зоны и периоды (Кировская обл. — price_zone_id 157; актуальный период — первый); '
        + 'action=indices — индексы по price_zone_id и period_id, или по query/resource_code/group_number. '
        + 'Цены НЕ выдумывай — только из ответа; в ответе с ценами указывай источник «ФГИС ЦС (Минстрой России)». Только чтение.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['meta', 'indices'], description: 'meta — зоны и периоды; indices — сами индексы' },
          price_zone_id: { type: 'integer', description: 'Ценовая зона (Кировская обл. — 157)' },
          period_id: { type: 'integer', description: 'Период из action=meta (актуальный — первый)' },
          group_number: { type: 'integer', description: 'Номер группы однородных ресурсов' },
          resource_code: { type: 'string', description: 'Код ресурса (частичное совпадение)' },
          query: { type: 'string', description: 'Поиск по наименованию ресурса/группы' },
          limit: { type: 'integer', description: 'Сколько строк (до 50)' }
        },
        required: ['action']
      }
    }
  }
];

/**
 * Инструменты, которые меняют данные и потому требуют подтверждения РП.
 *
 * `preview_tkp` здесь намеренно НЕТ: он ничего не пишет (ни строки в БД, ни
 * файла, ни номера) и подтверждения не требует — карточка «Предпросмотр»
 * заставляла бы РП «согласовывать» чтение. По той же причине здесь нет
 * `list_tkp` и `open_tkp`: они только читают.
 *
 * `preview_calc` и `diff_customer_xlsx` тоже НЕ здесь (пакеты G/H): what-if
 * и сверка xlsx — чистое чтение, без записи сессии и без confirm.
 */
const WRITE_TOOLS = new Set([
  // ── ДЕФЕКТ 02.12.2026: разбор спрашивал подтверждение ──────────────────
  // `run_analysis` и `create_analysis_session` стояли здесь, поэтому РП на
  // «разбери тендер» получал карточку «Запустить анализ?» вместо разбора.
  // Заказчик просил дважды: разбор делается ТОЛЬКО в чате, агент заполняет
  // карточку сам, без контура подтверждений.
  //
  // Это НЕ денежная операция и НЕ отправка наружу: создаётся внутренняя
  // сессия разбора и заполняется ДВ. Откатить можно повторным разбором.
  // Чтение документа и заполнение своей же карточки подтверждения не требуют.
  'patch_position', 'patch_positions', 'run_calc', 'edit_finance', 'attach_to_card',
  'make_tkp', 'edit_tkp', 'send_tkp', 'make_excel', 'make_report', 'send_letter',
  'make_obs_letter',
  // `generate_image` здесь БОЛЬШЕ НЕТ (01.12.2026, решение заказчика):
  // «нарисуй викинга» должно рисовать сразу, без карточки. Трата ~4 ₽ и
  // дневной лимит 20 запросов/20 картинок — это защита внутри инструмента,
  // а не повод спрашивать каждый раз.
  //
  // `create_analysis_session` тоже убран (02.12.2026): сессия разбора —
  // внутренняя запись, её создание не спрашивают.
  // Этап 0ц: заполнение внешних форм и привязка готового файла. Оба кладут
  // файл в карточку/на диск — без подтверждения РП такого не делаем.
  'fill_form', 'attach_filled_form',
  // 23.11.2026: меняет карточку контрагента (ИНН/КПП/ОГРН/почта/контакты).
  // Без подтверждения нельзя — это запись в справочник клиентов.
  'enrich_customer',
  // ── Этап 0л: файлы агента ──────────────────────────────────────────────
  // Создание, правка, удаление, перемещение и привязка к карточке меняют
  // состояние диска или карточки. Чтение (`list_dir`, `glob`, `grep`,
  // `read_agent_file`) подтверждения НЕ требует — это как `list_tkp`.
  'write_agent_file', 'edit_agent_file', 'delete_agent_file',
  'move_agent_file', 'attach_agent_file',
  // ── Этап 0н: произвольный отчёт ────────────────────────────────────────
  // Создаёт файл по всей базе и кладёт его в рабочую папку. Без подтверждения
  // нельзя: РП должен сначала увидеть структуру («4 колонки, 284 строки»).
  'make_report_any',
  // 10.12.2026: выгрузка SELECT→xlsx без прогона строк через модель
  // (иначе query_data × N упирается в лимит шагов — conv 1267).
  'export_query_xlsx',
  // ── Этапы 1–3: паритет с модалками (23.11.2026) ────────────────────────
  // Всё, что РП делает кнопками в анализе и просчёте. `delete_position` и
  // `finalize_calc` необратимы — подтверждение обязательно. `answer_gap`
  // меняет то, что блокирует просчёт, поэтому тоже под подтверждением.
  'add_position', 'delete_position', 'delete_positions', 'set_positions', 'answer_gap',
  'edit_mtr', 'edit_plan', 'finalize_calc', 'edit_estimate',
  // ── Этап 2: средние (23.11.2026) ───────────────────────────────────────
  // `request_docs` ОТПРАВЛЯЕТ ПИСЬМО — необратимое наружу действие, без
  // подтверждения нельзя. `approve_all` меняет статус всех позиций разом.
  //
  // `expert_norms` здесь БОЛЬШЕ НЕТ (правка 24.11.2026, этап 4 приёмки):
  // он только ищет кандидатов и возвращает их с id — ни `saveStage`, ни
  // INSERT/UPDATE в обработчике нет. Лишнее подтверждение на чистое чтение
  // тормозит работу: РП согласовывал даже просмотр предложений. Запись
  // делает `apply_expert_norm` — он остаётся под подтверждением.
  'remove_mtr', 'apply_expert_norm', 'request_docs',
  'cancel_analysis', 'save_to_card', 'approve_all',
  // ── Этап 3: низкие (23.11.2026) ────────────────────────────────────────
  // `reset_stage` стирает позиции/пробелы/смету — необратимо, поэтому под
  // подтверждением. `delete_session` убирает сессию из работы, `refine_file`
  // дописывает ТЗ (влияет на следующую пересборку).
  'refine_file', 'reset_stage', 'delete_session',
  // ── Правка и удаление по просьбе РП (04.12.2026) ───────────────────────
  // Бригада, заезды, чек-лист и откат. Сервис умел это давно
  // (applyCrewPatch/applyVisitPatch — путь модалки), но в чате инструментов
  // не было: на «убери мастера» Мимир отвечал отказом.
  'edit_crew', 'edit_visits', 'set_checklist_answer', 'clear_checklist_answer',
  'undo_last',
  // ── Пакет J: склад WRITE (03.12.2026) ──────────────────────────────────
  // Резерв и выдача меняют stock / stock_reservations / stock_movements —
  // без подтверждения РП нельзя.
  'reserve_stock', 'issue_stock',
  // ── Harness CRM (15.12.2026) ───────────────────────────────────────────
  // `crm_call` умеет выполнить ЛЮБОЕ действие манифеста, включая закрытие
  // анализа, задачу, пропуск. Ставить его в WRITE_TOOLS целиком нельзя:
  // тогда чтение (GET) тоже спрашивало бы подтверждение и работа вставала.
  // Поэтому признак записи определяется по самому действию — см.
  // `isWriteCall()` и проверку в роуте чата.
  'crm_call',
  // ── Закрытие анализа (16.12.2026) ──────────────────────────────────────
  // Отдельный write-инструмент: собирает контракт PUT /rp-review и
  // перечитывает карточку. Подтверждение обязательно — закрытие необратимо.
  'close_analysis',
  // ── Общая папка офиса (17.12.2026) ─────────────────────────────────────
  // Запись и правка файлов на шаре офиса. `list_shared_drive` — чтение,
  // в WRITE_TOOLS не входит; ПОЛНОЙ замены нет: редактирование идёт через
  // find+replace / append / office-edit с копией .bak.
  'write_shared_file', 'edit_shared_file'
]);

/**
 * Write-инструменты с реальным исполнением — все девять.
 *
 * ── История (F-3, 18.11.2026) ────────────────────────────────────────────
 * Верификатор нашёл: 7 из 9 write-инструментов отвечали `requires_confirm`
 * и ПОСЛЕ подтверждения тоже, а `/confirm` при этом писал в историю
 * «Подтверждено». То есть чат сообщал об успехе несуществующей работы.
 *
 * Четыре инструмента долго оставались заглушками, потому что «не было
 * конвейера». Конвейеры нашлись в самом проекте, и каждый подключён к
 * готовому сервисному пути, а не к своей копии логики:
 *   • make_tkp      — черновик ТКП по закрытому просчёту;
 *   • send_letter   — черновик письма со сквозным номером;
 *   • run_analysis  — `analyze-job.beginAnalyze` (тот же job-lock, что у
 *                     POST /stage/analyze), помечает сессию running;
 *   • patch_position — `mimir-tender-stages.applyPositionPatch` + saveStage:
 *                     тот же путь, что у POST /stage/patch, включая
 *                     пересчёт Σ mh и optimistic lock по версии;
 *   • run_calc      — сборка сметы `asgard_v1` из плана просчёта
 *                     (`rp-tech-plan` + `asgard-smeta`), иначе — из уже
 *                     сохранённого `estimate_draft`;
 *   • make_excel    — `asgard-smeta-xlsx.buildAsgardSmetaXlsx` (живые
 *                     формулы =C*E, SUM, IF) + `saveDocumentsForEntity`;
 *                     для ДВ и МТР — ExcelJS с формулами по строке;
 *   • make_report   — `document-generator.generateDirectorReportDocx`
 *                     (бланк ООО «Асгард-Сервис») / чек-лист анализа;
 *                     pdf — через libreoffice, иначе честный отказ;
 *   • edit_finance  — `asgard-smeta.recalcAsgardSmeta` по правке финансов
 *                     (тот же пересчёт, что в карточке просчёта);
 *   • attach_to_card — запись в `documents` (тендер) или
 *                     `pre_tender_requests.manual_documents` (заявка) по
 *                     тем же правилам, что у загрузчика карточки;
 *   • edit_tkp      — правка черновика ТКП с серверным пересчётом итога
 *                     (та же формула НДС/скидки, что у создания) и тем же
 *                     линтером `client-doc-lint`, что у POST /api/tkp;
 *   • send_tkp      — повторяет `POST /api/tkp/:id/send` (src/routes/tkp.js,
 *                     1138-1217): PDF → письмо через `crm-mailer.sendCrmEmail`
 *                     → status=sent + перевод тендера. Это отправка КЛИЕНТУ.
 */
const IMPLEMENTED_WRITE_TOOLS = new Set([
  'make_tkp', 'edit_tkp', 'send_tkp', 'send_letter',
  'make_obs_letter',
  'patch_position', 'patch_positions', 'run_calc', 'make_excel', 'make_report',
  'edit_finance', 'attach_to_card',
  // ── Harness CRM (15.12.2026) ───────────────────────────────────────────
  // `crm_call` умеет и чтение, и запись, поэтому лежит в WRITE_TOOLS. Без
  // этой строки он был бы «write, но не implemented» — `executeTool`
  // бессрочно отвечал бы `requires_confirm`, и ЛЮБОЕ действие harness
  // (даже «покажи график оплат») вставало бы на карточке подтверждения.
  // Нужно ли спрашивать — решает `isWriteCall()` по самому действию.
  'crm_call',
  // Закрытие анализа (16.12.2026): отдельный write-инструмент с перечитыванием
  // карточки после записи. Подтверждение обязательно — закрытие необратимо.
  'close_analysis',
  // Общая папка офиса (17.12.2026): запись/правка файлов на шаре. Реальные
  // пути shared-drive-ops → shared-drive-fs (jail) + office-edit/office-build.
  'write_shared_file', 'edit_shared_file',
  // ── ДЕФЕКТ 01.12.2026: два инструмента были в WRITE_TOOLS, но НЕ здесь ──
  // `executeTool` для «write, но не implemented» безусловно отвечает
  // `requires_confirm`. РП нажимал «Создать» — и получал ту же карточку
  // снова. Снаружи это выглядело как «Действие НЕ выполнено — Требует
  // подтверждения РП», и генерация картинок не работала ВООБЩЕ.
  //
  // Гейт не ловил: `mimir-boundaries.test.js` проверял только
  // NOT_IMPLEMENTED_WRITE_TOOLS (он пуст), а пересечение
  // WRITE_TOOLS ⊆ IMPLEMENTED_WRITE_TOOLS не проверял никто.
  //
  // `generate_image` здесь НЕТ: по решению заказчика (01.12.2026) рисование
  // идёт без карточки подтверждения.
  //
  // `run_analysis` и `create_analysis_session` убраны 02.12.2026 вместе с
  // WRITE_TOOLS: разбор в чате подтверждения не требует.
  // Этап 0ц (23.11.2026): форма заполняется `form-filler` и кладётся в
  // карточку через `saveDocumentsForEntity` / `attach_to_card` — тот же путь,
  // что у остальных генераторов, своей записи в БД здесь нет.
  'fill_form', 'attach_filled_form',
  // 23.11.2026: дополнение карточки контрагента — HANDLERS.enrich_customer,
  // путь customer-enrich.enrichCustomerFromEmail (тот же, что у конвейера
  // писем), своей копии записи нет.
  'enrich_customer',
  // ── Этап 0л: файлы агента ──────────────────────────────────────────────
  // `agent-file-tools.js` — реальные операции с диском и привязка через
  // `document-generator.saveDocumentsForEntity` (тот же путь, что у смет и
  // писем). Заглушек нет: каждый из пяти что-то делает.
  'write_agent_file', 'edit_agent_file', 'delete_agent_file',
  'move_agent_file', 'attach_agent_file',
  // Этап 0н: `report-any.js` — реальные xlsx (живые SUBTOTAL) и docx (docx-lib).
  'make_report_any',
  // 10.12.2026: SELECT → xlsx через executeSafeSQL + writeAgentFile(rows).
  'export_query_xlsx',
  // Этапы 1–3: всё через `loadStage` → правка → `saveStage` — тот же путь,
  // что у роутов модалки, с ростом версии и optimistic lock.
  'add_position', 'delete_position', 'delete_positions', 'set_positions', 'answer_gap',
  'edit_mtr', 'edit_plan', 'finalize_calc', 'edit_estimate',
  // Правка/удаление и откат: тот же путь loadStage → saveStage.
  'edit_crew', 'edit_visits', 'set_checklist_answer', 'clear_checklist_answer',
  'undo_last',
  // Этап 2: `request_docs` реально отправляет письмо, `apply_expert_norm`
  // утверждает экспертный черновик. `expert_norms` здесь НЕТ (24.11.2026) —
  // он только читает и предлагает кандидатов, записи не делает.
  'remove_mtr', 'apply_expert_norm', 'request_docs',
  'cancel_analysis', 'save_to_card', 'approve_all',
  // Этап 3: `reset_stage` стирает позиции/пробелы/смету (необратимо),
  // `delete_session` убирает сессию из работы, `refine_file` дописывает ТЗ.
  'refine_file', 'reset_stage', 'delete_session',
  // Пакет J: реальные пути stock-ops.reserveStock и applyDelta/logMove
  // как у POST /api/stock/reserve и /api/stock/issue.
  'reserve_stock', 'issue_stock'
]);

/**
 * Write-инструменты, которых в этой версии НЕТ.
 *
 * Список ПУСТ намеренно и оставлен как точка расширения: `executeTool` и
 * `/confirm` читают его, чтобы честно ответить `not_implemented`. Пока в
 * `WRITE_TOOLS` нет инструмента без конвейера, добавлять сюда нечего —
 * заглушек среди write-инструментов не осталось.
 */
const NOT_IMPLEMENTED_WRITE_TOOLS = new Set([]);

/**
 * Записать позиции разбора в карточку объёмов (личный черновик автора).
 *
 * До 07.12.2026 Мимир заполнял ТОЛЬКО `tender_analysis_checklists` (13
 * пунктов), а таблица объёмов карточки читает
 * `tender_rp_review_participant_drafts.draft_json.dv_positions`. Туда он не
 * писал ни разу: у Дениса (4705) и у дежурного РП (3474) `dv_positions`
 * оставались пустыми, и РП видел пустую карточку при отчёте «заполнил».
 *
 * Пишем в черновик ТОГО, кто спросил: у каждого РП свой черновик
 * (ключ `review_id, author_user_id, phase`), чужой не трогаем.
 *
 * @returns {Promise<number>} сколько позиций легло в карточку
 */
async function persistDraftPositions(db, opts) {
  const o = opts || {};
  const tenderId = Number(o.tenderId) || 0;
  const userId = Number(o.userId) || 0;
  const positions = Array.isArray(o.positions) ? o.positions : [];
  if (!tenderId || !userId) return 0;
  // Пустой разбор не затирает уже заполненную карточку: сохранение пустоты
  // поверх работы РП — худший вариант из возможных.
  if (!positions.length) return 0;

  const drafts = require('./rp-review-drafts');
  const review = await ensureReviewRow(db, tenderId, userId);

  const phase = 'analysis';
  const existing = await drafts.getMyDraft(db, review.id, userId, phase);
  const prev = existing ? drafts.parseJson(existing.draft_json) : {};

  const a = o.analysis || {};
  // Поля карточки — один к одному с тем, что читает `rp_review_modal.js`.
  // `dv_positions` — главное: именно его рисует таблица объёмов.
  const patch = {
    dv_positions: positions,
    summary: a.summary != null ? a.summary : (prev.summary || null),
    scope: a.scope != null ? a.scope : (prev.scope || null),
    risks: a.risks != null ? a.risks : (prev.risks || null),
    questions_for_customer: a.questions != null ? a.questions : (prev.questions_for_customer || null),
    duration_days: a.schedule_days != null ? a.schedule_days : (prev.duration_days || null),
    // План заездов и бригада — их карточка тоже показывает; без них срок и
    // ФОТ не считаются, и таблица выглядит «заполненной наполовину».
    analysis_crew: a.crew != null ? a.crew : (prev.analysis_crew || null),
    visit_plan: a.visit_plan != null ? a.visit_plan : (prev.visit_plan || null),
    recommendation: a.recommendation != null ? a.recommendation : (prev.recommendation || null),
    mode: 'analysis'
  };
  // Пустые значения не перетирают уже заполненное.
  Object.keys(patch).forEach((k) => {
    if (patch[k] == null && prev[k] != null) patch[k] = prev[k];
  });

  const draftJson = { ...prev, ...patch };
  await drafts.upsertMyDraft(db, {
    reviewId: review.id,
    tenderId,
    authorUserId: userId,
    phase,
    draftJson,
    status: (existing && existing.status) || 'working',
    mimirSessionUid: o.sessionUid || null
  });

  return positions.length;
}

/**
 * После любой правки ДВ в сессии — сразу зеркалим в карточку автора.
 *
 * ── Зачем (аудит переписки Дениса 07.12.2026) ────────────────────────────
 * Мимир пишет в `tkp_quick_sessions.stage_state`, а РП смотрит
 * `tender_rp_review_participant_drafts.draft_json.dv_positions`. Это два
 * разных места. Днём Денис руками довёл карточку до 23 позиций, а сессия
 * Мимира осталась с 41 мусорной строкой. Следующий вызов get_analysis
 * читал сессию и «правил» уже несуществующие дубли — карточка и чат
 * расходились.
 *
 * Ошибка зеркала не роняет основную правку: сессия уже сохранена.
 *
 * @returns {Promise<{synced:number, error?:string}>}
 */
async function syncDraftFromStage(db, user, opts) {
  const o = opts || {};
  const tenderId = Number(o.tenderId) || 0;
  const userId = Number(user && user.id) || 0;
  const state = o.state || {};
  const positions = Array.isArray(state.positions) ? state.positions : [];
  if (!tenderId || !userId || !positions.length) return { synced: 0 };
  try {
    const n = await persistDraftPositions(db, {
      tenderId,
      userId,
      sessionUid: o.sessionUid || null,
      positions,
      analysis: {
        summary: state.summary || null,
        schedule_days: state.schedule_days != null ? state.schedule_days : null,
        visit_plan: state.visit_plan || null,
        crew: state.crew || null,
        scope: state.scope || null,
        risks: state.risks || null,
        questions: state.questions_for_customer || null,
        recommendation: state.recommendation || null
      }
    });
    return { synced: n };
  } catch (e) {
    return { synced: 0, error: String(e && e.message ? e.message : e).slice(0, 120) };
  }
}

/**
 * Посчитать ответы чек-листа честно: заглушки ≠ заполнение.
 *
 * ── Зачем (переписка Дениса 07.12.2026) ──────────────────────────────────
 * `save_to_card` отчитался «13 из 19 пунктов заполнено». Из них 5 — это
 * «уточняется у заказчика» с `pending_call: true`. РП открыл карточку и
 * увидел вопросы, а не ответы. Считаем отдельно: реальные / ждут звонка /
 * всего ключей.
 */
function countChecklistAnswers(answers) {
  const ans = answers && typeof answers === 'object' ? answers : {};
  let real = 0;
  let pending = 0;
  let total = 0;
  for (const k of Object.keys(ans)) {
    const v = ans[k];
    if (v == null) continue;
    total += 1;
    const isPending = !!(v && (v.pending_call === true
      || /уточняется|требует звонка/i.test(String(v.value || ''))
      || String(v.source || '') === 'требует звонка'));
    if (isPending) pending += 1;
    else if (String((v && v.value) || '').trim()) real += 1;
  }
  return { real, pending, total };
}

/**
 * Строка `tender_rp_reviews` для тендера; создаёт, если карточки ещё нет.
 * Нужен только id — все остальные поля ведёт сам роут карточки.
 */
async function ensureReviewRow(db, tenderId, userId) {
  const found = await db.query(
    'SELECT id FROM tender_rp_reviews WHERE tender_id = $1 ORDER BY id DESC LIMIT 1',
    [tenderId]
  );
  if (found.rows[0]) return found.rows[0];
  const made = await db.query(`
    INSERT INTO tender_rp_reviews (tender_id, started_by_user_id, analysis_owner_user_id, analysis_started_at)
    VALUES ($1, $2, $2, NOW())
    ON CONFLICT (tender_id) DO UPDATE SET tender_id = EXCLUDED.tender_id
    RETURNING id
  `, [tenderId, userId]);
  return made.rows[0];
}

// ═══════════════════════════════════════════════════════════════════════════
// ВЫПОЛНЕНИЕ
// ═══════════════════════════════════════════════════════════════════════════

const HANDLERS = {
  /**
   * ── СКЛАД, НОМЕНКЛАТУРА И БАЗА ЦЕН (этап 25, 01.12.2026) ────────────────
   *
   * Требование: Мимир сам смотрит склад, номенклатуру, историю закупок и
   * цены — «у кого покупали перчатки и за сколько». Не «передать промптом»,
   * а инструмент.
   *
   * Данные есть с самого начала: products (1328), price_records (1744),
   * v_last_price_by_product (1319), stock, stock_movements, suppliers.
   * Не было ни одного инструмента — в реестре (mimir-tools-registry.js) по
   * складу было 0 совпадений, а `query_data` режет по областям и на товарах
   * без привязки к тендеру отдавал пустоту.
   *
   * Все шесть — ТОЛЬКО ЧТЕНИЕ. Склад этими инструментами не меняется.
   */

  /**
   * Найти товары по названию/артикулу.
   *
   * Поиск терпим к регистру и раскладке (латиница в артикуле), но НЕ угадывает
   * смысл: «перчатки» найдут и х/б, и нитриловые — выбор за человеком.
   */
  async search_products(db, user, args) {
    const a = args || {};
    const q = String(a.query || '').trim();
    const limit = Math.min(Number(a.limit) || 20, 50);
    if (q.length < 2) return fail('NO_ARG', 'не удалось: нужен запрос от 2 символов');

    const params = ['%' + q.toLowerCase() + '%'];
    // ── ДЕФЕКТ 01.12.2026: поиск падал целиком ────────────────────────────
    // В условии стояло `p.search_keywords`, а такой колонки в `products`
    // НЕТ (проверено information_schema на dev и на проде). Каждый вызов
    // search_products отвечал `DB_SCHEMA: column p.search_keywords does not
    // exist` — то есть поиск по номенклатуре не работал ВООБЩЕ, а вместе с
    // ним get_product/get_stock/compare_prices, которые ищут через него.
    //
    // Ищем по тому, что реально есть: название и артикул. Если в будущем
    // появится колонка синонимов — добавлять её надо через проверку схемы,
    // а не жёсткой ссылкой в SQL.
    let sql = `SELECT p.id, p.name, p.article, p.unit, p.is_consumable,
                      p.min_stock_level,
                      (SELECT coalesce(sum(s.quantity),0) FROM stock s WHERE s.product_id = p.id) AS qty,
                      lp.unit_price AS last_price, lp.supplier_name AS last_supplier,
                      lp.recorded_at AS last_at
                 FROM products p
                 LEFT JOIN v_last_price_by_product lp ON lp.product_id = p.id
                WHERE p.deleted_at IS NULL
                  AND (lower(p.name) LIKE $1 OR lower(coalesce(p.article,'')) LIKE $1)`;
    if (a.category) { params.push(Number(a.category)); sql += ` AND p.category_id = $${params.length}`; }
    params.push(limit);
    sql += ` ORDER BY p.name LIMIT $${params.length}`;

    const rows = (await db.query(sql, params)).rows;
    if (!rows.length) {
      return 'не найдено: в номенклатуре нет товара по «' + q + '». '
        + 'Это значит, что позицию ещё не заводили, — а не что её нет на складе.';
    }
    const lines = rows.map((r) => {
      const price = r.last_price != null
        ? Number(r.last_price).toFixed(2) + ' ₽' + (r.last_supplier ? ' (' + r.last_supplier + ')' : '')
        : 'цены нет';
      return `#${r.id} ${r.name}` + (r.article ? ' [арт. ' + r.article + ']' : '')
        + ` — на складе ${Number(r.qty)} ${r.unit || ''}`
        + `, последняя цена ${price}`
        + (Number(r.qty) <= Number(r.min_stock_level || 0) ? ' · НИЖЕ МИНИМУМА' : '');
    });
    return clip('Найдено ' + rows.length + ' по «' + q + '»:\n' + lines.join('\n')
      + '\n\nКарточка товара: /warehouse/product/<id>. '
      + 'История цен — get_price_history, сравнение с рынком — compare_prices.');
  },

  /**
   * Сгенерировать картинку и прислать её в чат (этап 24, 01.12.2026).
   *
   * Лимит: 20 запросов и 20 генераций в сутки на пользователя. Проверяется
   * ДО обращения к RouterAI — иначе деньги списываются, а потом выясняется,
   * что лимит исчерпан.
   *
   * Файл кладём в uploads/mimir-images/<user>/ и отдаём артефактом
   * (mimir-artifacts подхватит url и покажет карточку с превью).
   */
  async generate_image(db, user, args) {
    const a = args || {};
    const prompt = String(a.prompt || '').trim();
    if (prompt.length < 3) return fail('NO_ARG', 'не удалось: нужно описание картинки (prompt) от 3 символов');

    const img = require('./image-gen');
    const style = img.STYLES[a.style] ? a.style : 'photo';
    const size = img.SIZES[a.size] ? a.size : '1024x1024';
    const count = Math.max(1, Math.min(Number(a.count) || 1, img.MAX_COUNT));

    const DAILY_REQ = 20;
    const DAILY_IMG = 20;
    const uid = Number(user && user.id) || 0;
    if (!uid) return fail('NO_ACCESS', 'не удалось: нельзя определить пользователя для учёта лимита');

    // ── 1. Проверка лимита ДО траты ─────────────────────────────────────
    let used = { requests: 0, images: 0 };
    try {
      const r = await db.query(
        `SELECT requests, images FROM mimir_image_quota WHERE user_id=$1 AND day=CURRENT_DATE`, [uid]);
      if (r.rows[0]) used = { requests: Number(r.rows[0].requests), images: Number(r.rows[0].images) };
    } catch (e) {
      // Нет таблицы — миграция V519 не применена. Не блокируем генерацию,
      // но и не делаем вид, что лимит работает.
      return 'не удалось: учёт лимита недоступен — примените миграцию V519 ('
        + String(e.message).slice(0, 80) + ')';
    }

    if (used.requests >= DAILY_REQ) {
      return 'нельзя: дневной лимит запросов исчерпан (' + used.requests + ' из ' + DAILY_REQ
        + '). Сбросится завтра.';
    }
    if (used.images + count > DAILY_IMG) {
      const left = Math.max(0, DAILY_IMG - used.images);
      return 'нельзя: осталось ' + left + ' из ' + DAILY_IMG + ' картинок на сегодня, '
        + 'а вы просите ' + count + '. Уменьшите count.';
    }

    // ── 2. Ключ ─────────────────────────────────────────────────────────
    const apiKey = await img.resolveApiKey(db);
    if (!apiKey) return fail('PROVIDER', 'не удалось: ключ RouterAI не настроен — обратитесь к администратору');

    // ── 3. Генерация ────────────────────────────────────────────────────
    const fs = require('fs');
    const path = require('path');
    const dir = path.join(__dirname, '..', '..', 'uploads', 'mimir-images', String(uid));
    // ── EACCES: каталог принадлежит root, сервис — ubuntu ────────────────
    // Живой отказ 03.12.2026: `uploads/mimir-images` осталась root:root после
    // ручных скриптов, `mkdirSync` падал с EACCES, и РП видел «файл не
    // записался». Пытаемся вылечить права сами; если не вышло — говорим
    // администратору точную команду, а не «не удалось».
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
      const code = e && e.code;
      if (code === 'EACCES' || code === 'EPERM') {
        const root = path.join(__dirname, '..', '..', 'uploads', 'mimir-images');
        try { fs.chmodSync(root, 0o775); } catch (_) { /* не наш каталог */ }
        try {
          fs.mkdirSync(dir, { recursive: true });
          fs.chmodSync(root, 0o775);
        } catch (e2) {
          return fail('FILE_IO', 'не удалось: нет прав на uploads/mimir-images — '
            + String(e2.message).slice(0, 100)
            + '. На сервере: chown -R ubuntu:ubuntu uploads/mimir-images');
        }
      } else {
        return fail('FILE_IO', 'не удалось: каталог для картинок не создан — '
          + String(e.message).slice(0, 100));
      }
    }

    const made = [];
    for (let i = 0; i < count; i += 1) {
      const res = await img.generateOne({ prompt, style, size, apiKey });
      if (!res.ok) {
        // Первая картинка не вышла — отказ. Часть вышла — отдаём её и причину.
        if (!made.length) {
          return res.code === 'NO_CREDIT'
            ? 'не удалось: на счёте RouterAI закончились средства — генерация недоступна'
            : 'не удалось: картинка не сгенерирована — ' + (res.error || 'причина неизвестна');
        }
        made.push({ error: res.error });
        break;
      }
      const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
      const fileName = 'img_' + stamp + '_' + (i + 1) + '.' + res.ext;
      const abs = path.join(dir, fileName);
      try { fs.writeFileSync(abs, res.buffer); } catch (e) {
        return 'не удалось: файл не записан — ' + String(e.message).slice(0, 100);
      }
      made.push({
        file: fileName,
        url: '/uploads/mimir-images/' + uid + '/' + fileName,
        mime: res.mime,
        size: res.buffer.length,
        cost: res.cost,
      });
    }

    const success = made.filter((m) => m.url);
    if (!success.length) return 'не удалось: ни одной картинки не получилось';

    // ── 4. Списать лимит — только за ФАКТИЧЕСКИ сделанные ───────────────
    try {
      await db.query(
        `INSERT INTO mimir_image_quota (user_id, day, requests, images, last_at)
         VALUES ($1, CURRENT_DATE, 1, $2, NOW())
         ON CONFLICT (user_id, day) DO UPDATE
           SET requests = mimir_image_quota.requests + 1,
               images   = mimir_image_quota.images + $2,
               last_at  = NOW()`, [uid, success.length]);
    } catch (e) {
      // Картинки уже сделаны и лежат на диске — терять их из-за счётчика нельзя.
      console.warn('[mimir] image quota write failed: ' + (e && e.message));
    }

    const left = DAILY_IMG - (used.images + success.length);
    const first = success[0];
    try {
      return JSON.stringify({
        ok: true,
        file: first.file,
        url: first.url,
        mime: first.mime,
        size: first.size,
        files: success.map((m) => ({ name: m.file, url: m.url, mime: m.mime, size: m.size, kind: 'image' })),
        prompt: prompt.slice(0, 200),
        count: success.length,
        left_today: left,
        message: 'Картинка готова' + (success.length > 1 ? ' — ' + success.length + ' шт' : '')
          + '. Осталось на сегодня: ' + left + '.',
      });
    } catch (_) {
      return 'Картинка готова: ' + first.url;
    }
  },

  /** Полная карточка товара: наличие по складам, движения, история цен. */
  async get_product(db, user, args) {
    const a = args || {};
    let pid = Number(a.product_id) || 0;
    if (!pid && a.article) {
      const r = await db.query(
        `SELECT id FROM products WHERE lower(coalesce(article,'')) = lower($1) AND deleted_at IS NULL LIMIT 1`,
        [String(a.article).trim()]);
      pid = r.rows[0] ? Number(r.rows[0].id) : 0;
    }
    if (!pid) return fail('NO_ARG', 'не удалось: нужен product_id или article (найди через search_products)');

    const prod = (await db.query(
      `SELECT p.*, c.name AS category_name FROM products p
         LEFT JOIN product_categories c ON p.category_id = c.id
        WHERE p.id = $1 AND p.deleted_at IS NULL`, [pid])).rows[0];
    if (!prod) return 'не найдено: товара #' + pid + ' нет в номенклатуре';

    const slots = (await db.query(
      `SELECT s.quantity, s.unit, w.name AS warehouse, l.label AS place
         FROM stock s
         LEFT JOIN warehouses w ON w.id = s.warehouse_id
         LEFT JOIN warehouse_locations l ON l.id = s.location_id
        WHERE s.product_id = $1 AND s.quantity > 0
        ORDER BY w.name, l.label`, [pid])).rows;

    const moves = (await db.query(
      `SELECT movement_type, qty, unit, reason, created_at
         FROM stock_movements WHERE product_id = $1
        ORDER BY created_at DESC LIMIT 10`, [pid])).rows;

    const prices = (await db.query(
      `SELECT pr.unit_price, pr.unit, pr.notes,
              pr.recorded_at, pr.source, pr.doc_registry_id,
              coalesce(s.name, pr.supplier_name) AS supplier
         FROM price_records pr
         LEFT JOIN suppliers s ON s.id = pr.supplier_id
        WHERE pr.product_id = $1 AND pr.unit_price > 0
        ORDER BY pr.recorded_at DESC NULLS LAST LIMIT 15`, [pid])).rows;

    const total = slots.reduce((s, r) => s + Number(r.quantity || 0), 0);
    const out = [];
    out.push(`#${prod.id} ${prod.name}` + (prod.article ? ` [арт. ${prod.article}]` : ''));
    if (prod.category_name) out.push('Категория: ' + prod.category_name);
    out.push(`На складе: ${total} ${prod.unit || ''}`.trim());
    if (slots.length) {
      out.push('  по местам: ' + slots.map((s) =>
        `${s.warehouse || '—'}${s.place ? '/' + s.place : ''}: ${Number(s.quantity)}`).join(', '));
    } else {
      out.push('  остатка нет ни на одном складе');
    }
    if (Number(prod.min_stock_level) > 0) {
      out.push(`Минимум: ${Number(prod.min_stock_level)}`
        + (total <= Number(prod.min_stock_level) ? ' — НИЖЕ МИНИМУМА' : ''));
    }
    if (moves.length) {
      out.push('Последние движения:');
      for (const m of moves.slice(0, 5)) {
        out.push(`  ${new Date(m.created_at).toISOString().slice(0, 10)} ${m.movement_type} `
          + `${Number(m.qty)} ${m.unit || ''}${m.reason ? ' — ' + String(m.reason).slice(0, 60) : ''}`);
      }
    }
    if (prices.length) {
      out.push('История закупок (свежие):');
      for (const p of prices.slice(0, 8)) {
        const d = p.invoice_date ? new Date(p.invoice_date).toISOString().slice(0, 10) : 'дата неизв.';
        out.push(`  ${d} · ${Number(p.unit_price).toFixed(2)} ₽/${p.unit || prod.unit || 'ед.'}`
          + ` · ${p.supplier || 'поставщик неизв.'}`
          + (p.invoice_number ? ` · счёт ${p.invoice_number}` : '')
          + (p.quantity ? ` · ${Number(p.quantity)} ${p.unit || ''}` : ''));
      }
    } else {
      out.push('История закупок: пусто — по этому товару цен ещё не вносили');
    }
    out.push('Карточка: /warehouse/product/' + prod.id);
    return clip(out.join('\n'));
  },

  /** Остатки: что есть, где, чего ниже минимума. */
  async get_stock(db, user, args) {
    const a = args || {};
    const q = String(a.query || '').trim();
    const lowOnly = a.low_only === true;
    const params = [];
    let sql = `SELECT p.id, p.name, p.article, p.unit, p.min_stock_level,
                      coalesce(sum(s.quantity),0) AS qty,
                      string_agg(DISTINCT w.name, ', ') AS where_
                 FROM products p
                 LEFT JOIN stock s ON s.product_id = p.id AND s.quantity > 0
                 LEFT JOIN warehouses w ON w.id = s.warehouse_id
                WHERE p.deleted_at IS NULL`;
    if (q) { params.push('%' + q.toLowerCase() + '%'); sql += ` AND lower(p.name) LIKE $${params.length}`; }
    sql += ' GROUP BY p.id, p.name, p.article, p.unit, p.min_stock_level';
    if (lowOnly) {
      sql += ' HAVING coalesce(sum(s.quantity),0) <= coalesce(p.min_stock_level,0)'
        + ' AND coalesce(p.min_stock_level,0) > 0';
    } else {
      sql += ' HAVING coalesce(sum(s.quantity),0) > 0';
    }
    params.push(Math.min(Number(a.limit) || 30, 100));
    sql += ` ORDER BY coalesce(sum(s.quantity),0) ASC LIMIT $${params.length}`;

    const rows = (await db.query(sql, params)).rows;
    if (!rows.length) {
      return lowOnly
        ? 'Ниже минимума ничего нет — запасов хватает.'
        : 'На складе нет остатков' + (q ? ' по «' + q + '»' : '') + '.';
    }
    const lines = rows.map((r) => `#${r.id} ${r.name} — ${Number(r.qty)} ${r.unit || ''}`
      + (r.where_ ? ' (' + r.where_ + ')' : '')
      + (Number(r.min_stock_level) > 0 && Number(r.qty) <= Number(r.min_stock_level) ? ' · НИЖЕ МИНИМУМА' : ''));
    return clip((lowOnly ? 'Ниже минимума: ' : 'Остатки: ') + rows.length + '\n' + lines.join('\n'));
  },

  /**
   * Поиск по витрине склада: товары + единицы оборудования (17.12.2026).
   *
   * ── Зачем отдельный инструмент ───────────────────────────────────────
   * Дефект беседы 1232: на вопрос «какие АВД ПРЕУС у нас есть» Мимир искал
   * только `products` (номенклатуру) и ответил «нет». Техника живёт в
   * отдельном реестре `equipment` с серийниками и паспортами — там 7 единиц
   * ПРЕУС в наличии. Теперь один инструмент смотрит оба реестра через
   * `searchMarket` (тот же сервис, что `/api/warehouse/market/search`).
   */
  async search_market(db, user, args) {
    const a = args || {};
    const q = String(a.query || '').trim();
    if (q.length < 2) return fail('NO_ARG', 'не удалось: нужен запрос от 2 символов');
    const market = require('./warehouse-market');
    let res;
    try {
      res = await market.searchMarket(db, {
        q,
        kind: ['all', 'product', 'equipment'].includes(a.kind) ? a.kind : 'all',
        availability: ['all', 'in_stock', 'order'].includes(a.availability) ? a.availability : 'all',
        has_passports: ['all', 'yes', 'no'].includes(a.has_passports) ? a.has_passports : 'all',
        limit: Math.min(Number(a.limit) || 30, 100)
      });
    } catch (e) {
      return fail('DB_QUERY', 'не удалось прочитать витрину склада: '
        + (e && e.message ? e.message : 'ошибка БД'));
    }
    const items = Array.isArray(res && res.items) ? res.items : [];
    if (!items.length) {
      return 'не найдено: по запросу «' + q + '» на витрине склада (ни номенклатура, '
        + 'ни оборудование) ничего нет. Если нужен файл/паспорт — проверь общую папку '
        + 'через list_shared_drive(query="' + q + '").';
    }
    const lines = items.map((it) => {
      const kind = it.kind === 'equipment' ? 'ОБОРУДОВАНИЕ' : 'ТОВАР';
      const price = it.best_price != null
        ? Number(it.best_price).toLocaleString('ru-RU', { maximumFractionDigits: 2 }) + ' ₽'
        : 'нет цены';
      const where = it.location_label || it.warehouse_name || '';
      const qty = Number(it.stock_qty) || 0;
      const docs = Number(it.passport_count) > 0 ? ' · паспортов: ' + Number(it.passport_count) : '';
      const serial = it.serial ? ' · серийный ' + it.serial : '';
      return '#' + it.id + ' [' + kind + '] ' + it.title
        + ' — ' + (qty > 0 ? 'в наличии: ' + qty + ' ' + (it.unit || 'шт') : 'нет на складе')
        + (where ? ' (' + where + ')' : '')
        + ' · ' + price + docs + serial
        + (it.badge_label ? ' · ' + it.badge_label : '');
    });
    return clip('Витрина склада — найдено ' + items.length + ' по «' + q + '»'
      + ' (товаров и единиц оборудования вместе):\n' + lines.join('\n')
      + '\n\nДетали товара — get_product(product_id), паспорта — send_file/list_shared_drive, '
      + 'история закупок — get_price_history.');
  },

  /** История цен: у кого, когда и за сколько покупали. */
  async get_price_history(db, user, args) {
    const a = args || {};
    const pid = Number(a.product_id) || 0;
    if (!pid) return fail('NO_ARG', 'не удалось: нужен product_id (найди через search_products)');
    const params = [pid];
    let sql = `SELECT pr.unit_price, pr.unit,
                      pr.recorded_at, pr.notes,
                      pr.source, pr.source_url,
                      coalesce(s.name, pr.supplier_name) AS supplier, pr.supplier_id
                 FROM price_records pr
                 LEFT JOIN suppliers s ON s.id = pr.supplier_id
                WHERE pr.product_id = $1 AND pr.unit_price > 0`;
    if (a.supplier_id) { params.push(Number(a.supplier_id)); sql += ` AND pr.supplier_id = $${params.length}`; }
    sql += ' ORDER BY pr.recorded_at DESC NULLS LAST LIMIT 40';

    const rows = (await db.query(sql, params)).rows;
    if (!rows.length) return 'не найдено: по товару #' + pid + ' закупок ещё не было';

    const lines = rows.map((r) => {
      const d = r.invoice_date ? new Date(r.invoice_date).toISOString().slice(0, 10)
        : (r.recorded_at ? new Date(r.recorded_at).toISOString().slice(0, 10) : 'дата неизв.');
      return `${d} · ${Number(r.unit_price).toFixed(2)} ₽/${r.unit || 'ед.'}`
        + ` · ${r.supplier || 'поставщик неизв.'}`
        + (r.quantity ? ` · ${Number(r.quantity)} ${r.unit || ''}` : '')
        + (r.invoice_number ? ` · счёт ${r.invoice_number}` : '')
        + (r.source === 'ai_search' ? ' · ЦЕНА С РЫНКА (не наша закупка)' : '');
    });
    // Сводка полезна для «дорого или нет» — считаем только НАШИ закупки.
    const own = rows.filter((r) => r.source !== 'ai_search');
    let summary = '';
    if (own.length) {
      const prices = own.map((r) => Number(r.unit_price));
      summary = `\n\nНаши закупки: ${own.length} шт, минимум ${Math.min(...prices).toFixed(2)} ₽, `
        + `максимум ${Math.max(...prices).toFixed(2)} ₽.`;
    }
    return clip('История цен по товару #' + pid + ':\n' + lines.join('\n') + summary);
  },

  /** Закупки в пути: что заказано, у кого, когда придёт. */
  async get_procurement(db, user, args) {
    const a = args || {};
    const params = [];
    let sql = `SELECT pi.id, pi.name, pi.article, pi.quantity, pi.unit, pi.item_status,
                      pi.delivery_target, pi.actual_delivery,
                      pr.id AS request_id, pr.work_id, pr.needed_by, pr.delivery_deadline,
                      w.work_title, u.name AS proc_name
                 FROM procurement_items pi
                 JOIN procurement_requests pr ON pr.id = pi.procurement_id
                 LEFT JOIN works w ON w.id = pr.work_id
                 LEFT JOIN users u ON u.id = pr.proc_id
                WHERE pr.status NOT IN ('draft','dir_rejected','closed')`;
    if (a.query) {
      params.push('%' + String(a.query).toLowerCase() + '%');
      sql += ` AND lower(pi.name) LIKE $${params.length}`;
    }
    if (a.status) { params.push(String(a.status)); sql += ` AND pi.item_status = $${params.length}`; }
    if (a.work_id) { params.push(Number(a.work_id)); sql += ` AND pr.work_id = $${params.length}`; }
    sql += ' ORDER BY coalesce(pr.delivery_deadline, pr.needed_by) NULLS LAST LIMIT 50';

    const rows = (await db.query(sql, params)).rows;
    if (!rows.length) return 'Закупок в пути нет — ничего не заказано и не ожидается.';
    const lines = rows.map((r) => `#${r.id} ${r.name}` + (r.article ? ` [${r.article}]` : '')
      + ` — ${Number(r.quantity)} ${r.unit || ''}, статус ${r.item_status}`
      + (r.actual_delivery ? `, приход ${String(r.actual_delivery).slice(0, 10)}` : '')
      + (r.work_title ? `, для «${String(r.work_title).slice(0, 40)}»` : '')
      + (r.proc_name ? `, закупщик ${r.proc_name}` : ''));
    return clip('Закупки в пути: ' + rows.length + '\n' + lines.join('\n'));
  },

  /** Сравнение: наша цена против рынка и против других наших закупок. */
  async compare_prices(db, user, args) {
    const a = args || {};
    let pid = Number(a.product_id) || 0;
    if (!pid && a.query) {
      const r = await db.query(
        `SELECT id, name FROM products WHERE deleted_at IS NULL
            AND lower(name) LIKE $1 ORDER BY length(name) ASC LIMIT 1`,
        ['%' + String(a.query).toLowerCase() + '%']);
      pid = r.rows[0] ? Number(r.rows[0].id) : 0;
    }
    if (!pid) return fail('NO_ARG', 'не удалось: нужен product_id или query (найди через search_products)');

    const rows = (await db.query(
      `SELECT pr.unit_price, pr.unit, pr.recorded_at,
              pr.source, coalesce(s.name, pr.supplier_name) AS supplier
         FROM price_records pr
         LEFT JOIN suppliers s ON s.id = pr.supplier_id
        WHERE pr.product_id = $1 AND pr.unit_price > 0`, [pid])).rows;
    if (!rows.length) return 'не найдено: по товару #' + pid + ' цен нет — сравнивать не с чем';

    const own = rows.filter((r) => r.source !== 'ai_search');
    const market = rows.filter((r) => r.source === 'ai_search');
    const out = [];

    if (own.length) {
      const p = own.map((r) => Number(r.unit_price));
      const min = Math.min(...p), max = Math.max(...p);
      out.push(`Наши закупки: ${own.length} шт, ${min.toFixed(2)}–${max.toFixed(2)} ₽`);
      // Поставщик с минимальной ценой — самый полезный факт.
      const best = own.find((r) => Number(r.unit_price) === min);
      const worst = own.find((r) => Number(r.unit_price) === max);
      if (best && best.supplier) out.push(`  дешевле всего: ${best.supplier} — ${min.toFixed(2)} ₽`);
      if (worst && worst.supplier && worst !== best) out.push(`  дороже всего: ${worst.supplier} — ${max.toFixed(2)} ₽`);
      if (min > 0 && max > min) {
        out.push(`  разброс ${(max / min * 100 - 100).toFixed(1)}% — есть смысл торговаться`);
      }
    } else {
      out.push('Наших закупок нет — есть только цены с рынка.');
    }

    if (market.length) {
      const p = market.map((r) => Number(r.unit_price));
      out.push(`Рынок (поиск, требует проверки): ${Math.min(...p).toFixed(2)}–${Math.max(...p).toFixed(2)} ₽`);
      if (own.length) {
        const ourMin = Math.min(...own.map((r) => Number(r.unit_price)));
        const marketMin = Math.min(...p);
        const diff = (ourMin / marketMin * 100 - 100);
        out.push(`  наша лучшая цена ${diff <= 0 ? 'ниже' : 'выше'} рынка на ${Math.abs(diff).toFixed(1)}%`);
      }
    }
    out.push('\nВАЖНО: рыночные цены приходят из поиска, а не из прайса. '
      + 'Для решения о закупке их нужно подтвердить запросом поставщику.');
    return clip(out.join('\n'));
  },

  /**
   * Перечень документов тендера/заявки.
   * @param {object} db
   * @param {object} user — не используется, но сигнатура единая
   * @param {{tender_id?:number, pre_tender_id?:number}} args
   */
  async list_documents(db, user, args) {
    const ref = refOf(args);
    if (!ref.tender_id && !ref.pre_tender_id) {
      return fail('NO_ARG', 'не удалось: укажи tender_id или pre_tender_id');
    }
    const ctx = await mimirChat.loadContext(db, ref);
    const docs = Array.isArray(ctx.docs) ? ctx.docs : [];
    const meta = await docMetaMap(db, ref);

    const head = 'Документы ' + (ref.tender_id ? 'тендера #' + ref.tender_id : 'заявки #' + ref.pre_tender_id);
    if (!docs.length) {
      return head + ': не найдено. Файлов с извлечённым текстом нет — РП может загрузить их вручную.';
    }
    const lines = [];
    docs.forEach((doc, i) => {
      const name = firstOf(doc.original_name, doc.filename, 'документ');
      const info = meta.get(name.toLowerCase()) || {};
      const chars = String(doc.ocr_text || '').length;
      const size = info.size ? Math.max(1, Math.round(info.size / 1024)) + ' КБ' : 'размер неизв.';
      // Дефект этапа 0ш: «текста нет» без пояснения модель читает как «файла
      // нет» и отвечает РП «в документах ТЗ отсутствует». Уточняем, что файл
      // ЕСТЬ и его можно посмотреть картинкой — скан, чертёж, фото.
      const textPart = chars > 20
        ? ' · текст ' + Math.round(chars / 1000) + ' тыс. симв.'
        : (doc.ocr_status === 'failed'
          ? ' · текста нет (OCR не справился) — смотри как картинку: read_file mode=pages'
          : ' · текста нет (скан или чертёж) — смотри как картинку: read_file mode=pages');
      lines.push((i + 1) + '. ' + name + ' — ' + size
        + (info.role ? ' · ' + info.role : '')
        + textPart);
    });
    return clip(head + ' (найдено ' + docs.length + '):\n' + lines.join('\n'));
  },

  /**
   * Прочитать документ: текст или страницы картинками.
   * @param {object} db
   * @param {object} user
   * @param {{name:string, mode?:string, pages?:number[], tender_id?:number, pre_tender_id?:number}} args
   */
  async read_file(db, user, args) {
    const a = args || {};
    const ref = refOf(a);
    let name = String(a.name || a.file_name || '').trim();

    // ── Каталог чата: source=doc|agent|chat + id (15.12.2026) ────────────
    // Модель видит в промпте каталог `doc:4725`, `agent:12`, `chat:3` и
    // читает нужное выборочно. Раньше личный чат был слепым (нет tender_id
    // → ни list_documents, ни read_file), а загруженный файл вообще удалялся
    // после разбора.
    const catSource = String(a.source || '').trim().toLowerCase();
    if (['doc', 'agent', 'chat'].includes(catSource)) {
      return readFromCatalog(db, user, a, catSource);
    }

    // ── Чтение ЛЮБОГО файла по источнику (решение 05.12.2026) ────────────
    // Раньше `read_file` умел только документы тендера (`documents`), и
    // сканы счетов (228), платёжки, вложения писем (606) были недостижимы.
    // Теперь при явном `source` читаем из нужного места: путь находится по
    // id, дальше текст или страницы — как обычно.
    //
    // Это НЕ ломает прежний вызов: без `source` идём старым путём
    // (`name` + tender_id), которым пользуются существующие сценарии.
    const readSource = String(a.source || '').trim().toLowerCase();
    if (readSource) {
      const located = await locateFileForRead(db, a, readSource, user);
      if (!located.ok) return located.error;
      return readLocatedFile(located.abs, located.label, a, {
        onProgress: typeof a.__onProgress === 'function' ? a.__onProgress : null
      });
    }

    // ── Файл по document_id (01.12.2026) ──────────────────────────────────
    // ДЕФЕКТ по письму Д. Картунова (тендер 2215): «read_file не отвечает».
    // Модель видит в `list_documents` идентификаторы, но инструмент требовал
    // ИМЯ файла — а имя она передавала как `document_id`, и получала
    // «не указано имя файла». Разрешаем любой из двух способов.
    if (!name) {
      const docId = Number(a.document_id) || 0;
      if (docId) {
        const r = await db.query(
          `SELECT original_name, filename FROM documents WHERE id = $1`, [docId]
        ).catch(() => ({ rows: [] }));
        if (r.rows[0]) {
          name = String(r.rows[0].original_name || r.rows[0].filename || '').trim();
          if (ref.tender_id || ref.pre_tender_id) {
            // ref уже есть — имя нашли, идём дальше обычным путём.
          }
        } else {
          return 'не найдено: документа #' + docId + ' нет в карточке';
        }
      }
    }
    if (!name) {
      return 'не удалось: не указано имя файла. Передай name (из list_documents) '
        + 'или document_id — по нему имя найдётся само';
    }
    if (!ref.tender_id && !ref.pre_tender_id) {
      return fail('NO_ARG', 'не удалось: укажи tender_id или pre_tender_id — без них не определить, где искать файл');
    }
    const mode = String(a.mode || 'text').toLowerCase();

    if (mode === 'pages') {
      const found = await resolveDocFile(db, ref, name);
      if (!found.ok) return 'не удалось: ' + found.error;
      const isPdf = /pdf/i.test(found.mime || '') || /\.pdf$/i.test(name);
      // Скан (TIF/JPG/PNG/WEBP) — сразу картинкой, без pdftoppm (FAIL-4).
      // Проверяем раньше отказа «не PDF»: сюда приходит главный кейс
      // «прочитай чертёж», и он не должен упираться в PDF-ветку. Расширения
      // мало: файл мог прийти из почты без него, но с верным mime в базе.
      const imageExt = !!imageMimeFor(name);
      const isImage = !isPdf && (imageExt || /^image\//.test(String(found.mime || '')));
      if (isImage) {
        return imageAsVisionPage(name, found.abs, found.mime);
      }
      if (!isPdf) {
        return 'не удалось: «' + name + '» не PDF и не картинка — mode=pages умеет PDF '
          + '(png/jpg/webp/tif), для остальных используй mode=text.';
      }
      const want = Array.isArray(args.pages)
        ? args.pages.map((p) => Number(p)).filter((p) => Number.isFinite(p) && p > 0)
        : [];
      let conv;
      try {
        conv = await pdfToPageFiles(found.abs, MAX_PAGES, PAGES_DPI);
      } catch (e) {
        return 'не удалось: PDF не сконвертирован (' + e.message + ')';
      }
      try {
        const files = conv.pages;
        if (!files.length) return fail('CONVERTER', 'не удалось: PDF пустой — pdftoppm не дал ни одной страницы');
        const picked = want.length
          ? files.filter((f) => want.includes(f.page))
          : files;
        if (!picked.length) {
          return 'не удалось: страниц ' + want.join(', ') + ' нет в файле (всего ' + files.length + ')';
        }
        const out = [];
        for (const p of picked.slice(0, MAX_PAGES)) {
          const buf = await fsp.readFile(p.file);
          out.push({ page: p.page, mime: 'image/png', base64: buf.toString('base64') });
        }
        // Здесь лимит 3000 симв. не применяется осознанно: страницы — это
        // изображения, их смысл в байтах. Метаданные держим короткими.
        return JSON.stringify({
          mode: 'pages',
          name,
          total_pages: files.length,
          returned: out.length,
          truncated: files.length > out.length,
          pages: out
        });
      } finally {
        await fsp.rm(conv.tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    // mode=text: сначала штатный путь (documents / email_attachments)…
    //
    // ── Пагинация вместо обрезки (15.12.2026) ──────────────────────────
    // Раньше здесь стоял clip() с потолком 3000 символов: из документа на
    // 500 000 символов модель видела 0,6 %. Теперь отдаём кусками по limit
    // с явным адресом продолжения — «не обрезать» стало требованием.
    const offset = Math.max(0, Number(a.offset) || 0);
    // D-580 (WP2-2.7): clamp limit до MAX_DOC_OUT.
    const limit = Math.min(MAX_DOC_OUT, Number(a.limit) > 0 ? Number(a.limit) : MAX_DOC_OUT);
    const paged = (text, label) => {
      const page = sliceWithCursor(text, offset, limit);
      let out = '«' + label + '», текст: всего ' + page.total + ' символов, '
        + 'показано ' + page.body.length + ' с позиции ' + offset + '.\n' + page.body;
      if (page.next == null) out += '\n[документ прочитан полностью]';
      else out += '\n…[не конец: продолжение — read_file(name="' + label
        + '", offset=' + page.next + ')]';
      return out;
    };

    const res = await mimirChat.loadDocumentText(db, ref, name);
    if (res && res.ok) {
      return paged(String(res.text || ''), res.name || name);
    }

    // ── Текст в БД пуст, а файл есть на диске (18.12.2026) ───────────────
    // Раньше read_file возвращал «не удалось: ... текста нет» и модель шла
    // дальше, так и не прочитав скан/архив. Теперь пробуем диск: экстрактор
    // сам делает OCR скана, LibreOffice для .doc/.xls, распаковку .zip/.7z.
    if (res && (res.emptyText || res.notFound)) {
      let found = null;
      try { found = await resolveDocFile(db, ref, name); } catch (_) { found = null; }
      if (found && found.ok) {
        const fromDisk = await readLocatedFile(found.abs, name, { mode: 'text' }, {
          onProgress: typeof a.__onProgress === 'function' ? a.__onProgress : null
        });
        if (fromDisk && !/^не удалось/.test(fromDisk) && !/текст не извлечён/.test(fromDisk)) {
          return fromDisk + '\n[прочитано с диска: документ есть, текст в карточке не был сохранён]';
        }
        return fromDisk || ('не удалось: ' + ((res && res.error) || 'документ не найден'));
      }
    }

    // …затем ручные файлы заявки: РП считает их такими же документами.
    const manual = await manualDocText(db, ref, name);
    if (manual && manual.ok) {
      return paged(String(manual.text || ''), name);
    }
    if (manual && !manual.ok) return 'не удалось: ' + manual.error;

    return 'не удалось: ' + ((res && res.error) || 'документ не найден');
  },

  /**
   * Поиск по всем файлам беседы (и объекту при scope=all).
   *
   * Требование заказчика: «пусть читает не все подряд, а только нужное».
   * Возвращает `source:id` и смещение, чтобы сразу читать точное место.
   */
  async search_files(db, user, args) {
    return searchFiles(db, user, args);
  },

  /**
   * Каталог действий CRM (15.12.2026).
   * Только чтение: отдаёт человеческий список того, что можно вызвать.
   */
  async crm_discover(db, user, args) {
    const harness = require('./mimir-crm-harness');
    // Роль передаём из проверенного user, а не из аргументов модели: иначе
    // она могла бы «попросить» каталог чужой роли.
    const a = Object.assign({}, args || {}, {
      role: String((user && user.role) || '').toUpperCase()
    });
    return harness.discover(a);
  },

  /**
   * Выполнить действие CRM от имени пользователя.
   *
   * Права НЕ проверяются здесь: их проверяет сам роут теми же
   * `requireRoles`/`requirePermission`, что и для человека. Это принципиально:
   * второй список прав неизбежно разойдётся (как разошлись три копии
   * `SEE_ALL_ROLES`).
   */
  async crm_call(db, user, args) {
    const a = args || {};
    const harness = require('./mimir-crm-harness');
    const server = a.__fastify || (db && db.__fastify) || null;
    const res = await harness.call({
      server,
      token: a.__token || '',
      id: a.id,
      // Путь и метод — для адресов, которых нет в ядре (16.12.2026).
      path: a.path || null,
      method: a.method || null,
      params: a.params || {},
      body: a.body || null
    });
    if (res.error) return 'не удалось: ' + res.error;
    const head = (res.ok ? 'Выполнено' : 'Не выполнено')
      + ' [' + res.status + '] ' + (res.entry ? res.entry.label : '');
    return head + '\n' + res.text;
  },

  /**
   * Закрыть анализ тендера (16.12.2026).
   *
   * ── Зачем отдельный инструмент ────────────────────────────────────────
   * Контракт закрытия разбросан: `PUT /api/tenders/:id/rp-review` читает
   * `finalize`, `mode`, `decision`, `reject_reason`, `reject_preset`, а
   * `report_json` нельзя затирать (там разбор). Модель перебирала это
   * через crm_call 7–10 итераций (беседы 1275/1276), а после 200
   * отчитывалась «закрыл», хотя роут сделал `save_draft`.
   *
   * Здесь: читаем текущий review → мёржим report_json (не затираем) →
   * вызываем тот же PUT через inject (права проверяет роут) → ПЕРЕЧИТЫВАЕМ
   * review и возвращаем ФАКТ (analysis_finalized_at, decision, is_final).
   * Слово «закрыто» возможно только когда поле реально проставлено.
   */
  async close_analysis(db, user, args) {
    const a = args || {};
    const tenderId = Number(a.tender_id) || 0;
    const decision = String(a.decision || '').trim().toLowerCase();
    if (!tenderId) return fail('NO_ARG', 'не удалось: нужен tender_id');
    if (decision !== 'submit' && decision !== 'reject') {
      return fail('BAD_ARG', 'не удалось: decision должен быть submit или reject');
    }
    if (decision === 'reject' && !a.reject_preset && !String(a.reject_reason || '').trim()) {
      return fail('NO_ARG', 'не удалось: для «не подаём» нужна причина — reject_preset или reject_reason');
    }
    const server = a.__fastify || (db && db.__fastify) || null;
    const token = a.__token || (db && db.__token) || '';
    if (!server || typeof server.inject !== 'function') {
      return fail('DB_QUERY', 'не удалось: сервер не передан в инструмент');
    }

    const getReview = async () => {
      const r = await server.inject({
        method: 'GET',
        url: '/api/tenders/' + tenderId + '/rp-review',
        headers: { authorization: 'Bearer ' + token }
      });
      let j = null;
      try { j = JSON.parse(String(r.body || '')); } catch (_) { j = null; }
      return { status: Number(r.statusCode) || 0, json: j, text: String(r.body || '') };
    };

    const before = await getReview();
    if (before.status === 401 || before.status === 403) {
      return 'нельзя: нет доступа к карточке анализа тендера #' + tenderId
        + ' под вашей ролью (это те же права, что в интерфейсе)';
    }
    if (before.status >= 400 || !before.json || !before.json.review) {
      return 'не найдено: карточка анализа тендера #' + tenderId + ' не прочитана '
        + '(статус ' + before.status + ')';
    }
    const rev = before.json.review;
    if (rev.analysis_finalized_at) {
      return JSON.stringify({
        ok: true, already_closed: true, tender_id: tenderId,
        decision: rev.decision || null,
        analysis_finalized_at: rev.analysis_finalized_at,
        message: 'Анализ уже закрыт' + (rev.decision === 'reject' ? ' решением «не подаём»' : '')
          + (rev.analysis_finalized_at ? ' (' + rev.analysis_finalized_at + ')' : '')
      });
    }

    // report_json мёржим, а не заменяем: там разбор (scope, risks, summary…).
    let rj = {};
    try {
      rj = typeof rev.report_json === 'string' ? JSON.parse(rev.report_json) : (rev.report_json || {});
    } catch (_) { rj = {}; }
    const merged = Object.assign({}, rj, {
      mode: 'analysis',
      decision
    });
    if (decision === 'reject') {
      if (a.reject_preset) merged.reject_preset = String(a.reject_preset);
      if (a.reject_reason) merged.reject_reason = String(a.reject_reason).slice(0, 2000);
    }
    if (a.summary && !String(merged.summary || '').trim()) merged.summary = String(a.summary).slice(0, 4000);

    const body = {
      finalize: true,
      mode: 'analysis',
      decision,
      report_json: merged,
      expected_updated_at: rev.updated_at || undefined
    };
    // ADMIN/HEAD_PM, не являющийся хозяином фазы, должен явно подтвердить
    // перезапись чужого финала (роут: override_as_admin). Без флага роут
    // честно отвечает 403 need_override — и это правильное поведение.
    if (a.force === true) body.override_as_admin = true;
    if (decision === 'reject') {
      if (a.reject_preset) body.reject_preset = String(a.reject_preset);
      if (a.reject_reason) body.reject_reason = String(a.reject_reason).slice(0, 2000);
    }

    const put = await server.inject({
      method: 'PUT',
      url: '/api/tenders/' + tenderId + '/rp-review',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json'
      },
      payload: body
    });
    const pStatus = Number(put.statusCode) || 0;
    let pJson = null;
    try { pJson = JSON.parse(String(put.body || '')); } catch (_) { pJson = null; }

    if (pStatus === 400) {
      const err = (pJson && pJson.error) || String(put.body || '').slice(0, 200);
      if (pJson && pJson.code === 'CHECKLIST_REQUIRED') {
        const miss = Array.isArray(pJson.missing) ? pJson.missing : [];
        return JSON.stringify({
          ok: false, tender_id: tenderId, code: 'CHECKLIST_REQUIRED',
          error: err,
          missing: miss,
          message: 'Анализ НЕ закрыт: заполни обязательные пункты чек-листа — '
            + miss.map((m) => (m.id || m) + (m.text ? ' «' + String(m.text).slice(0, 50) + '»' : '')).join('; ')
            + '. Отвечай через set_checklist_answer, потом повтори close_analysis.'
        });
      }
      return JSON.stringify({ ok: false, tender_id: tenderId, code: pJson && pJson.code, error: err,
        message: 'Анализ НЕ закрыт: ' + err });
    }
    if (pStatus === 403) {
      return JSON.stringify({
        ok: false, tender_id: tenderId, code: 'NO_ACCESS',
        error: (pJson && pJson.error) || 'Нет доступа',
        message: 'Закрыть анализ под вашей ролью нельзя — это тот же отказ, что в интерфейсе'
      });
    }
    if (pStatus === 409) {
      return JSON.stringify({
        ok: false, tender_id: tenderId, code: 'REVIEW_CONFLICT',
        error: (pJson && pJson.error) || 'карточка изменилась',
        message: 'Карточку с тех пор обновили — не закрываю. Перечитай карточку и повтори.'
      });
    }
    if (pStatus >= 400) {
      return JSON.stringify({
        ok: false, tender_id: tenderId, status: pStatus,
        error: (pJson && pJson.error) || String(put.body || '').slice(0, 200),
        message: 'Анализ НЕ закрыт (статус ' + pStatus + ')'
      });
    }

    // ФАКТ: перечитываем карточку и смотрим проставлено ли поле.
    const after = await getReview();
    const revAfter = after.json && after.json.review ? after.json.review : {};
    const closed = !!revAfter.analysis_finalized_at;
    const snap = revAfter.analysis_snapshot || (after.json && after.json.analysis_snapshot) || null;
    return JSON.stringify({
      ok: closed,
      tender_id: tenderId,
      analysis_finalized_at: revAfter.analysis_finalized_at || null,
      decision: revAfter.decision || null,
      is_final: revAfter.is_final === true,
      reject_preset: (snap && snap.reject_preset) || null,
      reject_reason: (snap && snap.reject_reason) || null,
      message: closed
        ? ('Анализ закрыт: ' + (revAfter.decision === 'reject' ? 'не подаём' : 'подаём')
          + (revAfter.is_final ? ', is_final=true' : '')
          + (snap && snap.reject_reason ? ' · причина: ' + String(snap.reject_reason).slice(0, 160) : ''))
        : 'Сервер ответил ' + pStatus + ', но analysis_finalized_at НЕ проставлен — анализ НЕ закрыт'
    });
  },

  /**
   * Структурная сводка контракта адреса по коду роута (16.12.2026).
   *
   * Решение заказчика: Мимир может ЧИТАТЬ код для понимания логики
   * проверки и контракта, но не изменять его и не выводить исходный код
   * РП. Отдаём только сводку: метод, путь, читаемые поля тела, роли,
   * коды ошибок.
   */
  async read_contract(db, user, args) {
    const a = args || {};
    const manifest = require('./mimir-crm-manifest');
    let entry = manifest.getEntry(a.id);
    if (!entry && a.path) entry = manifest.findByPath(a.method || 'GET', a.path);
    if (!entry) return fail('NO_ARG', 'не удалось: не найден адрес — укажи id из crm_discover или path');
    const contracts = require('./mimir-route-contracts');
    return contracts.describe(entry);
  },

  /**
   * Проверить манифест против живого Fastify (диагностика, не для РП).
   */
  async crm_manifest_check(db, user, args) {
    const a = args || {};
    const harness = require('./mimir-crm-harness');
    const server = a.__fastify || (db && db.__fastify) || null;
    const r = await harness.checkManifest(server, a.__token || '');
    const lines = ['Проверено адресов: ' + r.total + ', подтверждено: ' + r.ok];
    if (r.missing.length) {
      lines.push('Не найдено:');
      r.missing.forEach((m) => lines.push('  ' + m.id + ' (' + m.path + ') — ' + m.reason));
    }
    if (r.problems.length) {
      lines.push('Ошибки вызова:');
      r.problems.forEach((p) => lines.push('  ' + p.id + ' — ' + p.error));
    }
    if (!r.missing.length && !r.problems.length) lines.push('Все адреса манифеста на месте.');
    return lines.join('\n');
  },

  /**
   * Фрагмент вокруг совпадения: модель не должна читать 60 тыс. символов
   * ради одного шифра нормы.
   * @param {object} db
   * @param {object} user
   * @param {{name:string, query:string, tender_id?:number, pre_tender_id?:number}} args
   */
  async find_in_document(db, user, args) {
    const ref = refOf(args);
    const name = String((args && args.name) || '').trim();
    const query = String((args && args.query) || '').trim();
    if (!name || !query) return fail('NO_ARG', 'не удалось: нужны name и query');
    if (query.length < 2) return 'не удалось: запрос короче 2 символов — будет найдено всё подряд';

    // ── Параметры выборки (15.12.2026) ──────────────────────────────────
    // Было жёстко 5 совпадений по 400 символов: на ведомости с сотней
    // упоминаний шифра модель видела 5 и делала вывод «данных мало», а
    // повторные вызовы (до 37 раз в одном ходе) не давали большего.
    const wantLimit = Math.min(100, Math.max(1, Number(args && args.limit) || 20));
    const ctxChars = Math.min(2000, Math.max(400, Number(args && args.context) || 400));
    const skip = Math.max(0, Number(args && args.offset) || 0);

    // ── Скан без текстового слоя (17.12.2026) ────────────────────────────
    // После read_file модель зовёт find_in_document по тому же имени. Тот шёл
    // через loadDocumentText → OCR заново (110 с!). Если файл есть на диске
    // (uploads/agent_files) — читаем через КЭШИРУЮЩИЙ экстрактор: OCR один
    // раз на файл, дальше мгновенно.
    let text = '';
    let res = null;
    let usedCache = false;
    if (name) {
      const fileFound = await resolveDocFile(db, ref, name).catch(() => ({ ok: false }));
      if (fileFound && fileFound.ok && fileFound.abs) {
        try {
          const extract = require('./invoice-doc-text');
          const cached = typeof extract.extractTextCached === 'function'
            ? await extract.extractTextCached(fileFound.abs, name)
            : await extract.extractInvoiceFileText(fileFound.abs, name);
          const cachedText = cached && (cached.ok ? cached.text : (cached.text || ''));
          if (cachedText && String(cachedText).trim()) {
            text = String(cachedText);
            usedCache = true;
          }
        } catch (_) { /* ниже — обычный путь */ }
      }
    }
    if (!text) {
      res = await mimirChat.loadDocumentText(db, ref, name);
      text = res && res.ok ? String(res.text || '') : '';
      if (!text) {
        const manual = await manualDocText(db, ref, name);
        if (manual && manual.ok) text = String(manual.text || '');
        else if (manual && !manual.ok) return 'не удалось: ' + manual.error;
      }
    }
    if (!text) return 'не удалось: ' + ((res && res.error) || 'текст документа недоступен');
    void usedCache;

    const hay = text.toLowerCase();
    const needle = query.toLowerCase();
    const all = [];
    let from = 0;
    // Считаем ВСЕ совпадения: модели нужно точное число, а не «5+».
    while (all.length < 5000) {
      const at = hay.indexOf(needle, from);
      if (at < 0) break;
      all.push(at);
      from = at + needle.length;
    }
    if (!all.length) {
      return 'В «' + name + '» совпадений по «' + query + '» не найдено (документ ' + text.length + ' симв.)';
    }

    const hits = all.slice(skip, skip + wantLimit);
    const parts = ['«' + name + '»: всего совпадений ' + all.length
      + ', показано ' + hits.length
      + (skip ? ' (начиная с ' + (skip + 1) + '-го)' : '')
      + ', документ ' + text.length + ' симв.'];
    hits.forEach((at, i) => {
      const start = Math.max(0, at - ctxChars);
      const end = Math.min(text.length, at + needle.length + ctxChars);
      const frag = text.slice(start, end).replace(/\s+/g, ' ').trim();
      parts.push('\n[' + (skip + i + 1) + '] (offset ' + start + ') …' + frag + '…');
    });
    const shownTo = skip + hits.length;
    if (shownTo < all.length) {
      parts.push('\n…[не конец: продолжение — find_in_document(name="' + name
        + '", query="' + query + '", offset=' + shownTo + ')]');
    }
    if (all.length > 5000) parts.push('\n[совпадений больше 5000 — уточни запрос]');
    return clip(parts.join('\n'), MAX_DOC_OUT);
  },

  /**
   * Состояние анализа по сессии: этап, ДВ, пробелы, решение, план.
   * @param {object} db
   * @param {object} user
   * @param {{session_uid:string}} args
   */
  async get_analysis(db, user, args) {
    const a = args || {};
    let uid = String(a.session_uid || '').trim();

    // ── Сессия по объекту, если uid не передан (01.12.2026) ───────────────
    // ДЕФЕКТ по письму Д. Картунова (тендер 2215): «ни get_analysis не
    // отвечает». Две причины — ReferenceError на `token` (исправлен в
    // роуте) и эта: инструмент требовал `session_uid`, которого у модели в
    // чате нет. Она знает только тендер. План обещал поиск по объекту —
    // делаем его здесь, чтобы «как разбор?» работало без магии.
    if (!uid) {
      const tenderId = Number(a.tender_id) || 0;
      const preId = Number(a.pre_tender_id) || 0;
      if (!tenderId && !preId) {
        return 'не удалось: нужен session_uid либо tender_id / pre_tender_id — '
          + 'по какому объекту смотреть разбор';
      }
      const found = await db.query(
        tenderId
          ? `SELECT session_uid FROM tkp_quick_sessions
              WHERE tender_id = $1 ORDER BY id DESC LIMIT 1`
          : `SELECT session_uid FROM tkp_quick_sessions
              WHERE pre_tender_id = $1 ORDER BY id DESC LIMIT 1`,
        [tenderId || preId]).catch(() => ({ rows: [] }));
      if (!found.rows[0]) {
        return 'не найдено: по ' + (tenderId ? 'тендеру #' + tenderId : 'заявке #' + preId)
          + ' сессии разбора ещё нет. Запустите разбор — сессия создастся сама.';
      }
      uid = String(found.rows[0].session_uid);
    }
    const have = await tableColumns(db, 'tkp_quick_sessions');
    if (!have.size) return fail('DB_SCHEMA', 'не найдено: таблицы tkp_quick_sessions нет в этой базе');

    const sel = [
      'session_uid',
      have.has('status') ? 'status' : 'NULL::text AS status',
      have.has('stage') ? 'stage' : 'NULL::text AS stage',
      have.has('stage_state') ? 'stage_state' : 'NULL::jsonb AS stage_state',
      have.has('updated_at') ? 'updated_at' : 'NULL::timestamp AS updated_at'
    ].join(', ');
    const r = await db.query(
      `SELECT ${sel} FROM tkp_quick_sessions WHERE session_uid = $1 LIMIT 1`,
      [uid]
    );
    const sess = r.rows[0];
    if (!sess) return 'не найдено: сессия ' + uid + ' отсутствует';
    if (!have.has('stage_state')) {
      return 'Сессия ' + uid + ' найдена, но в базе нет колонки stage_state '
        + '(миграция V468 не применена) — анализа, ДВ и просчёта нет.';
    }

    const st = (sess.stage_state && typeof sess.stage_state === 'object') ? sess.stage_state : {};
    const positions = Array.isArray(st.positions) ? st.positions : [];
    const gaps = Array.isArray(st.gaps) ? st.gaps : [];
    const calc = (st.calc && typeof st.calc === 'object') ? st.calc : {};

    const out = [];
    out.push('Сессия ' + uid + ' · этап ' + firstOf(sess.stage, '—')
      + ' · статус ' + firstOf(sess.status, '—') + ' · обновлена ' + d(sess.updated_at));

    out.push('\nВЕДОМОСТЬ ОБЪЁМОВ: ' + positions.length + ' поз.');
    let mhSum = 0;
    // ── id в каждой строке (07.12.2026) ──────────────────────────────────
    // Раньше печатался только порядковый номер, а `id` не было вовсе. Модель
    // видела «4. СО 2201-3» и шла удалять «позицию 4», хотя настоящий id —
    // `p4-2`. Резолвер по номеру попадал в ДРУГУЮ строку, и Мимир удалял не
    // то, что просили. Без id массовые операции (delete_positions,
    // set_positions, keep_position_ids) невозможны в принципе.
    //
    // Лимит поднят с 25 до 60: на реальных ведомостях (40–60 строк) это
    // покрывает почти всё, а `clip` ниже всё равно страхует длину. Если строк
    // больше — честно говорим, сколько скрыто, и модель зовёт get_analysis
    // повторно с нужным диапазоном.
    const SHOW_POS = 60;
    let noMh = 0;
    let noDates = 0;
    let warrantyYes = 0;
    let warrantyNo = 0;
    positions.slice(0, SHOW_POS).forEach((p, i) => {
      const mh = Number(p.mh) || 0;
      mhSum += mh;
      const ps = String((p && p.period_start) || '').slice(0, 10);
      const pe = String((p && p.period_end) || '').slice(0, 10);
      const gaps = [];
      if (!(mh > 0)) gaps.push('нет чел·ч');
      if (!ps || !pe) gaps.push('нет дат');
      const w = p && p.is_warranty;
      const wMark = w === true ? 'гарант' : (w === false ? 'не гарант' : '');
      out.push('  ' + (i + 1) + '. [' + String(p.id || '—') + '] '
        + String(p.name || '').slice(0, 90)
        + ' | ' + (p.volume != null ? p.volume : '—') + ' ' + (p.unit || '')
        + (mh > 0 ? ' | ' + Math.round(mh) + ' чел·ч' : '')
        + (ps && pe ? ' | ' + ps + '…' + pe : '')
        + (wMark ? ' | ' + wMark : '')
        + (p.category_code ? ' | ' + p.category_code : '')
        + (gaps.length ? ' ⚠ ' + gaps.join(', ') : ''));
    });
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i];
      const mh = Number(p && p.mh) || 0;
      if (i >= SHOW_POS) mhSum += mh;
      if (!(mh > 0)) noMh += 1;
      const ps = String((p && p.period_start) || '').slice(0, 10);
      const pe = String((p && p.period_end) || '').slice(0, 10);
      if (!ps || !pe) noDates += 1;
      if (p && p.is_warranty === true) warrantyYes += 1;
      else if (p && p.is_warranty === false) warrantyNo += 1;
    }
    if (positions.length > SHOW_POS) {
      out.push('  …и ещё ' + (positions.length - SHOW_POS) + ' поз. (показаны первые '
        + SHOW_POS + '; id остальных — в карточке)');
    }
    if (mhSum > 0) out.push('  Σ трудоёмкость: ' + Math.round(mhSum) + ' чел·ч');
    // Гейт карточки анализа 10.12.2026: без mh+дат РП не закроет «Готово».
    if (positions.length) {
      const closeOk = noMh === 0 && noDates === 0;
      out.push('\nГОТОВНОСТЬ К ЗАКРЫТИЮ КАРТОЧКИ АНАЛИЗА: '
        + (closeOk ? 'да — у всех строк есть чел·ч и даты'
          : ('нет — без чел·ч: ' + noMh + ', без дат: ' + noDates
            + '. Дозаполни patch_positions / set_positions / edit_visits.')));
      if (warrantyYes || warrantyNo) {
        out.push('Пометка гарант: да=' + warrantyYes + ', нет=' + warrantyNo
          + ', не указано=' + (positions.length - warrantyYes - warrantyNo)
          + ' (на цену не влияет).');
      }
    }

    // ── Расхождение сессия ↔ карточка (аудит Дениса 07.12.2026) ─────────
    // РП правит карточку руками, Мимир читает сессию. Если числа не сходятся —
    // говорим прямо, иначе модель «чинит» уже несуществующие дубли.
    try {
      const tenderId = Number(sess.tender_id) || 0;
      const authorId = Number(user && user.id) || 0;
      if (tenderId && authorId) {
        const drafts = require('./rp-review-drafts');
        const { rows: revRows } = await db.query(
          'SELECT id FROM tender_rp_reviews WHERE tender_id = $1 ORDER BY id DESC LIMIT 1',
          [tenderId]
        );
        if (revRows[0]) {
          const draft = await drafts.getMyDraft(db, revRows[0].id, authorId, 'analysis');
          const dj = draft ? drafts.parseJson(draft.draft_json) : {};
          const cardN = Array.isArray(dj.dv_positions) ? dj.dv_positions.length : 0;
          if (cardN > 0 && cardN !== positions.length) {
            out.push('\n⚠ РАСХОЖДЕНИЕ: в сессии ' + positions.length
              + ' поз., в карточке РП — ' + cardN
              + '. Карточка могла быть поправлена руками. Перед массовым удалением'
              + ' или перезаписью сверься с РП или вызови set_positions по его списку.');
          }
        }
      }
    } catch (_) { /* сверка не должна ломать чтение */ }

    if (gaps.length) {
      const open = gaps.filter((g) => !g.resolved && !g.waived);
      out.push('\nПРОБЕЛЫ: ' + gaps.length + ', открытых ' + open.length);
      open.slice(0, 10).forEach((g) => {
        out.push('  · ' + firstOf(g.label, g.id, 'пробел')
          + (g.blocking ? ' [блокирующий]' : ''));
      });
      if (open.length > 10) out.push('  …и ещё ' + (open.length - 10));
    }

    if (st.decision) {
      const dec = st.decision;
      out.push('\nРЕШЕНИЕ: ' + (dec.go === true ? 'подаём' : dec.go === false ? 'отказ' : '—')
        + (dec.reason ? ' · ' + String(dec.reason).slice(0, 200) : ''));
    }

    const plan = [];
    plan.push(line('Рабочих дней', calc.work_days));
    plan.push(line('Календарных дней', calc.calendar_days));
    plan.push(line('Человеко-часов', calc.man_hours));
    plan.push(line('Бригад', calc.crews));
    plan.push(line('Людей в смене', calc.headcount_shift));
    plan.push(line('Заездов', calc.trip_count));
    const bp = calc.by_periods || {};
    plan.push(line('По периодам: дней', bp.calendar_days));
    plan.push(line('По периодам: пик людей', bp.peak_people));
    const planText = plan.filter(Boolean);
    if (planText.length) out.push('\nПЛАН:\n' + planText.join('\n'));

    return clip(out.filter(Boolean).join('\n'));
  },

  /**
   * Итоги просчёта. Себестоимость и цена живут в разных местах
   * (calc в stage_state, totals в estimate_draft) — читаем оба, чтобы
   * не показать маржу от неполных данных.
   * @param {object} db
   * @param {object} user
   * @param {{session_uid:string}} args
   */
  /**
   * Отдать экрану Мимир Live то, что нужно показать.
   *
   * Инструмент намеренно «глупый»: он не ходит в базу и не готовит данные.
   * К этому моменту модель уже достала их обычными инструментами (get_smeta,
   * get_tkp, list_documents) и передаёт готовый блок или ссылку. Задача
   * show_preview — сообщить экрану, ЧТО показать, и не требовать подтверждения
   * (это чтение, не запись).
   *
   * @param {object} db
   * @param {object} user
   * @param {{kind:string, title?:string, ref?:string, block?:object}} args
   */
  async show_preview(db, user, args) {
    const a = args || {};
    const kind = String(a.kind || '').trim();
    if (!kind) return fail('NO_ARG', 'не удалось: укажи kind (table|smeta|report|file|document)');

    const block = a.block && typeof a.block === 'object' ? a.block : null;
    const payload = {
      ok: true,
      kind,
      title: String(a.title || '').trim() || 'Просмотр',
      ref: a.ref ? String(a.ref) : null,
      block: block || null,
      note: block
        ? 'показано'
        : 'блок не передан: данные не найдены, назови цифру голосом',
    };
    return JSON.stringify(payload);
  },

  async get_smeta(db, user, args) {
    const a = args || {};
    let uid = String(a.session_uid || '').trim();

    // Сессия по объекту, если uid не передан (01.12.2026).
    // Модель в чате знает только тендер — требовать от неё session_uid значит
    // ломать обычный вопрос «покажи смету» (письмо Д. Картунова, тендер 2215).
    if (!uid) {
      const tenderId = Number(a.tender_id) || 0;
      const preId = Number(a.pre_tender_id) || 0;
      if (!tenderId && !preId) {
        return fail('NO_ARG', 'не удалось: нужен session_uid либо tender_id / pre_tender_id');
      }
      const f = await db.query(
        tenderId
          ? `SELECT session_uid FROM tkp_quick_sessions WHERE tender_id=$1 ORDER BY id DESC LIMIT 1`
          : `SELECT session_uid FROM tkp_quick_sessions WHERE pre_tender_id=$1 ORDER BY id DESC LIMIT 1`,
        [tenderId || preId]).catch(() => ({ rows: [] }));
      if (!f.rows[0]) {
        return 'не найдено: по ' + (tenderId ? 'тендеру #' + tenderId : 'заявке #' + preId)
          + ' просчёта ещё нет. Сначала разбор и просчёт.';
      }
      uid = String(f.rows[0].session_uid);
    }
    const have = await tableColumns(db, 'tkp_quick_sessions');
    if (!have.size) return fail('DB_SCHEMA', 'не найдено: таблицы tkp_quick_sessions нет в этой базе');

    const sel = [
      'session_uid',
      have.has('stage') ? 'stage' : 'NULL::text AS stage',
      have.has('status') ? 'status' : 'NULL::text AS status',
      have.has('stage_state') ? 'stage_state' : 'NULL::jsonb AS stage_state',
      have.has('estimate_draft') ? 'estimate_draft' : 'NULL::jsonb AS estimate_draft'
    ].join(', ');
    const r = await db.query(
      `SELECT ${sel} FROM tkp_quick_sessions WHERE session_uid = $1 LIMIT 1`,
      [uid]
    );
    const sess = r.rows[0];
    if (!sess) return 'не найдено: сессия ' + uid + ' отсутствует';

    const st = (sess.stage_state && typeof sess.stage_state === 'object') ? sess.stage_state : {};
    const calc = (st.calc && typeof st.calc === 'object') ? st.calc : {};
    const ed = sess.estimate_draft && typeof sess.estimate_draft === 'object'
      ? sess.estimate_draft
      : null;

    const totalsBlock = (ed && (ed.totals || (ed.analysis && ed.analysis.totals)
      || (ed.ai_meta && ed.ai_meta.estimate && ed.ai_meta.estimate.totals))) || null;
    const vatPct = Number(
      (totalsBlock && totalsBlock.vat_pct) ||
      (ed && ed.vat_pct) ||
      (ed && ed.ai_meta && ed.ai_meta.estimate && ed.ai_meta.estimate.vat_pct)
    ) || 20;

    let kpNoVat = Number(totalsBlock && totalsBlock.kp_no_vat)
      || Number(ed && ed.total_without_vat)
      || Number(ed && ed.subtotal)
      || Number(calc.total_sum)
      || null;
    let markup = Number(totalsBlock && totalsBlock.markup_multiplier)
      || Number(ed && ed.markup_multiplier)
      || Number(ed && ed.ai_meta && ed.ai_meta.estimate && ed.ai_meta.estimate.markup_multiplier)
      || Number(calc.markup_multiplier)
      || null;
    let cost = Number(totalsBlock && totalsBlock.cost)
      || Number(ed && ed.cost_total)
      || Number(ed && ed.ai_meta && ed.ai_meta.estimate && ed.ai_meta.estimate.cost)
      || Number(calc.cost_total)
      || null;

    // Себестоимость по строкам — последний резерв: если наценка неизвестна,
    // без суммы строк маржу посчитать нечем, а выдумывать её нельзя.
    if (!cost && ed && Array.isArray(ed.items) && ed.items.length) {
      const sum = ed.items.reduce((acc, it) => acc
        + (Number(it.cost) || Number(it.cost_total) || Number(it.cost_planned) || 0), 0);
      if (sum > 0) cost = sum;
    }
    if (!markup && cost && kpNoVat && cost > 0) markup = kpNoVat / cost;
    if (!cost && kpNoVat && markup && markup > 0) cost = kpNoVat / markup;
    const kpWithVat = Number(totalsBlock && totalsBlock.kp_with_vat)
      || Number(ed && ed.total_with_vat)
      || (kpNoVat ? kpNoVat * (1 + vatPct / 100) : null);
    const margin = (cost && kpNoVat && kpNoVat > 0) ? ((kpNoVat - cost) / kpNoVat * 100) : null;

    if (!cost && !kpNoVat) {
      return 'Сессия ' + uid + ' (' + firstOf(sess.stage, '—') + '): просчёт не выполнен — '
        + 'ни себестоимости, ни цены нет. Не придумываю цифры: сначала нужен расчёт.';
    }

    const out = [];
    out.push('Просчёт сессии ' + uid + ' · этап ' + firstOf(sess.stage, '—'));
    out.push(line('Себестоимость', cost != null ? money(cost) : null));
    out.push(line('Цена без НДС', kpNoVat != null ? money(kpNoVat) : null));
    out.push(line('НДС ' + num(vatPct, 2) + '%', (kpNoVat != null && kpWithVat != null)
      ? money(kpWithVat - kpNoVat) : null));
    out.push(line('Цена с НДС', kpWithVat != null ? money(kpWithVat) : null));
    out.push(line('Наценка', markup != null ? '×' + num(markup, 3) : null));
    out.push(line('Маржа', margin != null ? num(margin, 1) + '%' : null));

    if (ed && Array.isArray(ed.items) && ed.items.length) {
      out.push('\nСтрок в смете: ' + ed.items.length
        + ' (внутренних статей: ' + (Array.isArray(ed.items.__internal) ? ed.items.__internal.length : 0) + ')');
      ed.items.slice(0, 8).forEach((it) => {
        out.push('  · ' + String(it.name || it.title || 'позиция').slice(0, 80)
          + ' | ' + num(it.qty, 3) + ' ' + (it.unit || '')
          + ' | ' + money(it.total));
      });
      if (ed.items.length > 8) out.push('  …и ещё ' + (ed.items.length - 8));
    }
    const planText = joinLines([
      line('Рабочих дней', calc.work_days),
      line('Заездов', calc.trip_count)
    ]);
    if (planText) out.push('\nПЛАН:\n' + planText);
    return clip(out.filter(Boolean).join('\n'));
  },

  /**
   * Список ТКП тендера. ВАЖНО: total_sum — без НДС, final_sum — с НДС.
   * @param {object} db
   * @param {object} user
   * @param {{tender_id:number}} args
   */
  async get_tkp(db, user, args) {
    const tenderId = Number(args && args.tender_id) || 0;
    if (!tenderId) return fail('NO_ARG', 'не удалось: нужен tender_id');
    const r = await db.query(
      `SELECT id, tkp_number, number, left(COALESCE(subject, ''), 120) AS subject,
              total_sum, final_sum, status, client_decision, sent_at, created_at
         FROM tkp
        WHERE tender_id = $1
        ORDER BY id DESC LIMIT 20`,
      [tenderId]
    );
    if (!r.rows.length) return 'ТКП по тендеру #' + tenderId + ': не найдено';
    const lines = r.rows.map((t) => '· #' + t.id
      + (firstOf(t.tkp_number, t.number) ? ' ' + firstOf(t.tkp_number, t.number) : '')
      + ' — ' + firstOf(t.subject, 'без темы')
      + ' | без НДС ' + money(t.total_sum)
      + ' | с НДС ' + money(t.final_sum)
      + ' | ' + firstOf(t.status, '—')
      + (t.client_decision ? ' | решение: ' + t.client_decision : '')
      + ' | ' + d(t.created_at));
    return clip('ТКП по тендеру #' + tenderId + ' (' + r.rows.length + '):\n' + lines.join('\n'));
  },

  /**
   * Структурированный список ТКП тендера — для карточки выбора в чате.
   *
   * Зачем рядом с `get_tkp`: тот отдаёт текст для чтения моделью, а выбор
   * варианта требует полей (id, статус, суммы, has_pdf, автор) — из текста
   * фронт кнопок не нарисует. Тот же формат `variants`, что у дубль-чека
   * `make_tkp`, чтобы фронт обрабатывал оба ответа одинаково.
   *
   * @param {object} db
   * @param {object} user
   * @param {{tender_id:number}} args
   */
  async list_tkp(db, user, args) {
    const tenderId = Number(args && args.tender_id) || 0;
    if (!tenderId) return fail('NO_ARG', 'не удалось: нужен tender_id');
    const found = await tkpVariantsForTender(db, tenderId);
    if (!found.variants.length) {
      return JSON.stringify({
        ok: true,
        items: [],
        hidden_count: found.hidden_count,
        message: 'ТКП по тендеру нет'
          + (found.hidden_count ? ' (отменённых: ' + found.hidden_count + ')' : '')
      });
    }
    return JSON.stringify({
      ok: true,
      tender_id: tenderId,
      count: found.variants.length,
      hidden_count: found.hidden_count,
      items: found.variants,
      message: 'ТКП по тендеру: ' + found.variants.length
        + (found.hidden_count ? ' (отменённых скрыто: ' + found.hidden_count + ')' : '')
    });
  },

  /**
   * Открыть существующий ТКП — карточка + адрес готового PDF.
   *
   * `preview_url` — обычный GET (`GET /api/tkp/:id/pdf`, src/routes/tkp.js,
   * 981-1044). Фронт чата открывает такие адреса через fetch с Bearer-токеном
   * и показывает blob (`openArtifact` в mimir_chat_app.js), поэтому адрес
   * отдаём БЕЗ токена: токен в разметку попадать не должен.
   *
   * PDF честно помечаем: `pdf_path` заполняется при рендере. Если пусто —
   * has_pdf:false, и модель не должна утверждать, что файл готов.
   *
   * @param {object} db
   * @param {object} user
   * @param {{tkp_id:number}} args
   */
  async open_tkp(db, user, args) {
    const id = Number(args && args.tkp_id) || 0;
    if (!id) return fail('NO_ARG', 'не удалось: нужен tkp_id');
    const have = await tableColumns(db, 'tkp').catch(() => new Set());
    if (!have.size) return fail('DB_SCHEMA', 'не найдено: таблицы tkp нет в этой базе');

    const col = (name, cast) => (have.has(name) ? 't.' + name : 'NULL::' + (cast || 'text'));
    const r = await db.query(
      `SELECT t.id,
              ${col('subject')} AS subject,
              ${col('status')} AS status,
              ${col('kp_variant')} AS kp_variant,
              ${col('total_sum', 'numeric')} AS total_sum,
              ${col('final_sum', 'numeric')} AS final_sum,
              ${col('customer_name')} AS customer_name,
              ${col('contact_person')} AS contact_person,
              ${col('contact_email')} AS contact_email,
              ${col('contact_phone')} AS contact_phone,
              ${col('deadline')} AS deadline,
              ${col('validity_days', 'integer')} AS validity_days,
              ${col('pdf_path')} AS pdf_path,
              ${col('items', 'jsonb')} AS items,
              ${col('tender_id', 'integer')} AS tender_id,
              ${col('created_at', 'timestamp')} AS created_at
         FROM tkp t
        WHERE t.id = $1
        LIMIT 1`,
      [id]
    );
    const t = r.rows[0];
    if (!t) return 'не найдено: ТКП #' + id + ' отсутствует';

    // Позиции считаем по `items.items`: у ТКП из модалки и Мимира это массив
    // строк КП. Форма бывает разной (items / content_json), поэтому считаем
    // только явный массив и не выдумываем число.
    let itemsObj = t.items;
    if (typeof itemsObj === 'string') {
      try { itemsObj = JSON.parse(itemsObj); } catch (_) { itemsObj = null; }
    }
    const lines = Array.isArray(itemsObj && itemsObj.items) ? itemsObj.items
      : (Array.isArray(itemsObj) ? itemsObj : []);

    const hasPdf = !!firstOf(t.pdf_path);
    return JSON.stringify({
      ok: true,
      id: t.id,
      subject: firstOf(t.subject) || 'без темы',
      status: firstOf(t.status) || null,
      kp_variant: firstOf(t.kp_variant) || 'classic',
      total_sum: t.total_sum != null ? Number(t.total_sum) : null,
      final_sum: t.final_sum != null ? Number(t.final_sum) : null,
      customer_name: firstOf(t.customer_name) || null,
      contact_person: firstOf(t.contact_person) || null,
      contact_email: firstOf(t.contact_email) || null,
      contact_phone: firstOf(t.contact_phone) || null,
      deadline: firstOf(t.deadline) || null,
      validity_days: t.validity_days != null ? Number(t.validity_days) : null,
      tender_id: t.tender_id != null ? Number(t.tender_id) : null,
      preview_url: '/api/tkp/' + t.id + '/pdf',
      has_pdf: hasPdf,
      items_count: lines.length,
      created_at: t.created_at || null,
      message: hasPdf
        ? 'ТКП #' + t.id + ' готов, проверьте'
        : 'PDF не сгенерирован — откройте карточку для рендера'
    });
  },

  /**
   * Карточка работы. Работу можно найти и по тендеру — РП часто знает
   * только его.
   * @param {object} db
   * @param {object} user
   * @param {{work_id?:number, tender_id?:number}} args
   */
  async get_work(db, user, args) {
    const workId = Number(args && args.work_id) || 0;
    const tenderId = Number(args && args.tender_id) || 0;
    if (!workId && !tenderId) return fail('NO_ARG', 'не удалось: нужен work_id или tender_id');

    const sql = workId
      ? `SELECT w.*, u.name AS pm_name FROM works w
           LEFT JOIN users u ON u.id = w.pm_id
          WHERE w.id = $1 LIMIT 1`
      : `SELECT w.*, u.name AS pm_name FROM works w
           LEFT JOIN users u ON u.id = w.pm_id
          WHERE w.tender_id = $1 AND w.deleted_at IS NULL
          ORDER BY w.id DESC LIMIT 1`;
    const r = await db.query(sql, [workId || tenderId]);
    const w = r.rows[0];
    if (!w) {
      return workId
        ? 'не найдено: работы #' + workId + ' нет'
        : 'не найдено: по тендеру #' + tenderId + ' работа ещё не создана';
    }

    const out = [];
    out.push('Работа #' + w.id + (w.work_number ? ' · ' + w.work_number : ''));
    out.push(line('Название', w.work_title));
    out.push(line('Описание', w.description ? String(w.description).slice(0, 2000) : null));
    out.push(line('Заметки', w.notes ? String(w.notes).slice(0, 1200) : null));
    out.push(line('Статус', w.work_status));
    out.push(line('Объект', firstOf(w.object_name, w.object_address)));
    out.push(line('Город', w.city));
    out.push(line('Заказчик', w.customer_name));
    out.push(line('ИНН', w.customer_inn));
    out.push(line('Сумма контракта', money(w.contract_value)));
    out.push(line('НДС', w.vat_pct != null ? num(w.vat_pct, 2) + '%' : null));
    out.push(line('Себестоимость план', money(w.cost_plan)));
    out.push(line('Себестоимость факт', money(w.cost_fact)));
    out.push(line('Аванс получен', money(w.advance_received)));
    out.push(line('Остаток получен', money(w.balance_received)));
    out.push(line('Начало (план)', d(w.start_plan)));
    out.push(line('Начало (факт)', d(firstOf(w.start_fact, w.start_in_work_date))));
    out.push(line('Окончание (план)', d(w.end_plan)));
    out.push(line('Окончание (факт)', d(w.end_fact)));
    out.push(line('РП', firstOf(w.pm_name, w.pm_id ? 'user #' + w.pm_id : '')));
    out.push(line('Бригада (штат)', w.crew_size != null ? num(w.crew_size, 0) + ' чел.' : null));
    out.push(line('Тендер', w.tender_id ? '#' + w.tender_id : null));
    out.push(line('Доп. соглашение', w.work_kind && w.work_kind !== 'main'
      ? firstOf(w.work_kind, '') + (w.addendum_number ? ' ' + w.addendum_number : '') : null));
    out.push(line('ID работы', '#' + w.id));
    return clip(out.filter(Boolean).join('\n'));
  },

  /**
   * Счета работы.
   * @param {object} db
   * @param {object} user
   * @param {{work_id:number}} args
   */
  async get_invoices(db, user, args) {
    const a = args || {};
    let workId = Number(a.work_id) || 0;

    // Работа по тендеру или заявке, если work_id не передан (01.12.2026).
    // Тот же класс, что с `get_analysis` и `get_smeta`: в чате модель знает
    // объект, а не внутренний id работы.
    if (!workId) {
      const tenderId = Number(a.tender_id) || 0;
      const preId = Number(a.pre_tender_id) || 0;
      if (!tenderId && !preId) {
        return fail('NO_ARG', 'не удалось: нужен work_id либо tender_id / pre_tender_id');
      }
      const w = await db.query(
        `SELECT id FROM works
          WHERE deleted_at IS NULL
            AND (($1::int IS NOT NULL AND tender_id = $1)
              OR ($2::int IS NOT NULL AND pre_tender_id = $2))
          ORDER BY id DESC LIMIT 1`,
        [tenderId || null, preId || null]).catch(() => ({ rows: [] }));
      if (!w.rows[0]) {
        return 'не найдено: по ' + (tenderId ? 'тендеру #' + tenderId : 'заявке #' + preId)
          + ' работы ещё нет — счета появляются после создания работы.';
      }
      workId = Number(w.rows[0].id);
    }
    const r = await db.query(
      `SELECT id, invoice_number, invoice_date, amount, vat_pct, total_amount,
              status, paid_amount, due_date
         FROM invoices WHERE work_id = $1
        ORDER BY COALESCE(invoice_date, created_at::date) DESC NULLS LAST, id DESC LIMIT 50`,
      [workId]
    );
    if (!r.rows.length) return 'Счета по работе #' + workId + ': не найдено';
    let paid = 0;
    let total = 0;
    const lines = r.rows.map((v) => {
      paid += Number(v.paid_amount) || 0;
      total += Number(v.total_amount) || 0;
      return '· ' + firstOf(v.invoice_number, '#' + v.id)
        + ' от ' + d(v.invoice_date)
        + ' | без НДС ' + money(v.amount)
        + ' | НДС ' + num(v.vat_pct, 2) + '%'
        + ' | к оплате ' + money(v.total_amount)
        + ' | ' + firstOf(v.status, '—')
        + ' | оплачено ' + money(v.paid_amount)
        + (v.due_date ? ' | срок ' + d(v.due_date) : '');
    });
    return clip('Счета по работе #' + workId + ' (' + r.rows.length
      + '), итого ' + money(total) + ', оплачено ' + money(paid) + ':\n' + lines.join('\n'));
  },

  /**
   * Акты работы.
   * @param {object} db
   * @param {object} user
   * @param {{work_id:number}} args
   */
  async get_acts(db, user, args) {
    const workId = Number(args && args.work_id) || 0;
    if (!workId) return fail('NO_ARG', 'не удалось: нужен work_id');
    const r = await db.query(
      `SELECT id, act_number, act_date, amount, vat_pct, total_amount, status,
              signed_date, paid_date, act_type
         FROM acts WHERE work_id = $1
        ORDER BY COALESCE(act_date, created_at::date) DESC NULLS LAST, id DESC LIMIT 50`,
      [workId]
    );
    if (!r.rows.length) return 'Акты по работе #' + workId + ': не найдено';
    let total = 0;
    const lines = r.rows.map((a) => {
      total += Number(a.total_amount) || 0;
      return '· ' + firstOf(a.act_number, '#' + a.id)
        + ' от ' + d(a.act_date)
        + ' | без НДС ' + money(a.amount)
        + ' | с НДС ' + money(a.total_amount)
        + ' | ' + firstOf(a.status, '—')
        + (a.act_type ? ' | ' + a.act_type : '')
        + (a.signed_date ? ' | подписан ' + d(a.signed_date) : '')
        + (a.paid_date ? ' | оплачен ' + d(a.paid_date) : '');
    });
    return clip('Акты по работе #' + workId + ' (' + r.rows.length
      + '), сумма ' + money(total) + ':\n' + lines.join('\n'));
  },

  /**
   * Карточка контрагента + история.
   *
   * Своя выборка, а не loadCustomerContext: тот тянет поля вроде
   * customer_score, которых на части контуров нет (schema-drift), и
   * инструмент падал на живой базе. Здесь состав колонок читается из
   * information_schema — ответ всегда строится по факту.
   *
   * @param {object} db
   * @param {object} user
   * @param {{inn?:string, name?:string}} args
   */
  /**
   * Дополнение карточки контрагента реквизитами (23.11.2026).
   *
   * Мимир видит почту и документы объекта, но не мог перенести оттуда
   * ИНН/КПП/ОГРН/адрес в карточку. Теперь может: разбирает текст письма
   * (или берёт email_id) и дописывает только пустые поля.
   *
   * Писать без подтверждения нельзя (WRITE_TOOLS) — этот инструмент
   * меняет карточку, поэтому он в списке подтверждаемых.
   */
  async enrich_customer(db, user, args) {
    const a = args || {};
    const { enrichCustomerFromEmail } = require('./customer-enrich');
    const { extractRequisites } = require('./pre-tender-service');

    let text = String(a.text || '');
    let emailRow = null;

    // Текст из письма, если передан только email_id.
    // Реквизиты берём из inbox_applications: именно там живут
    // extracted_customer_* (в emails таких колонок нет — проверено на проде).
    // ВАЖНО: КПП и ОГРН ИИ извлекает давно, но до сих пор они никуда не
    // записывались — теперь идут в карточку.
    if (!text && a.email_id) {
      const er = await db.query(
        `SELECT e.id, e.body_text, e.body_html, e.subject,
                e.from_email, e.from_name,
                ia.extracted_customer_name    AS ex_name,
                ia.extracted_customer_inn     AS ex_inn,
                ia.extracted_customer_kpp     AS ex_kpp,
                ia.extracted_customer_ogrn    AS ex_ogrn,
                ia.extracted_customer_phone   AS ex_phone,
                ia.extracted_customer_contact_email AS ex_email,
                ia.extracted_customer_contact_person AS ex_person,
                ia.extracted_customer_address AS ex_address,
                ia.customer_city              AS ex_city
           FROM emails e
           LEFT JOIN inbox_applications ia ON ia.email_id = e.id
          WHERE e.id = $1
          LIMIT 1`,
        [Number(a.email_id)]
      );
      emailRow = er.rows[0] || null;
      if (!emailRow) return 'не найдено: письма #' + a.email_id + ' нет';
      text = String(emailRow.body_text || '') + '\n' + String(emailRow.body_html || '');
    }

    if (!text && !a.inn && !a.phone && !a.email && !a.name) {
      return fail('NO_ARG', 'не удалось: нужен текст письма (text или email_id) либо ключ поиска карточки');
    }

    // ВАЖНО (23.11.2026): письмо может прийти С НАШЕЙ подписью — сотрудник
    // переслал письмо клиента со своего адреса. Тогда from_email,
    // from_name и телефон из подписи — НАШИ, а не клиентские. Живой пример:
    // письмо #5658 «НАО СВЕЗА-Мантурово» от n.androsov@asgard-service.com —
    // телефон нашей компании находился в карточке «Асгард-Сервис» и
    // реквизиты клиента уезжали в нашу же карточку.
    // Поэтому телефон и почту из подписи берём только когда отправитель не наш.
    const senderIsOurs = (() => {
      const fe = String((emailRow && emailRow.from_email) || '').toLowerCase();
      const fn = String((emailRow && emailRow.from_name) || '').toLowerCase();
      return /@asgard-service\.com|@asgard-crm/.test(fe) || /асгард/.test(fn);
    })();

    // Реквизиты: явные аргументы важнее разбора текста.
    const fromText = text ? extractRequisites(text) : {};

    const res = await enrichCustomerFromEmail(db, {
      text,
      inn: a.inn || (emailRow && emailRow.ex_inn) || fromText.inn || null,
      kpp: a.kpp || (emailRow && emailRow.ex_kpp) || fromText.kpp || null,
      ogrn: a.ogrn || (emailRow && emailRow.ex_ogrn) || fromText.ogrn || null,
      name: a.name || (emailRow && emailRow.ex_name) || null,
      // Почта и телефон отправителя — только если отправитель НЕ наш.
      email: a.email || (emailRow && emailRow.ex_email)
        || (senderIsOurs ? null : (emailRow && emailRow.from_email)) || null,
      phone: a.phone || (emailRow && emailRow.ex_phone)
        || (senderIsOurs ? null : fromText.phone) || null,
      address: a.address || (emailRow && emailRow.ex_address) || fromText.address || null,
      city: (emailRow && emailRow.ex_city) || fromText.city || null,
      contactPerson: senderIsOurs ? null
        : ((emailRow && emailRow.ex_person) || (emailRow && emailRow.from_name) || null)
    });

    if (!res.updated) {
      if (res.reason === 'customer_not_found') {
        return 'карточка контрагента не найдена: нет совпадения по ИНН, телефону, домену почты или названию. Проверь реквизиты — заводить новую карточку из письма нельзя.';
      }
      if (res.reason === 'bad_inn') {
        return 'карточка не создана: ИНН не прошёл проверку контрольной суммы (или его нет). Реквизиты не записаны.';
      }
      if (res.reason === 'own_inn') {
        return 'карточка не создана: это ИНН нашей компании.';
      }
      if (res.reason === 'no_name') {
        return 'карточка не создана: нет осмысленного названия организации — не из чего её заводить.';
      }
      if (res.reason === 'nothing_new') {
        return 'в карточке #' + res.customerId + ' всё уже заполнено, добавлять нечего.';
      }
      return 'карточка не изменена: ' + (res.reason || 'неизвестная причина') + '.';
    }

    const parts = [];
    if (res.filled && res.filled.length) parts.push('поля: ' + res.filled.join(', '));
    if (res.contacts) parts.push('новых контактов: ' + res.contacts);
    const verb = res.created ? 'создана' : 'дополнена';
    return 'карточка контрагента #' + res.customerId + ' ' + verb
      + (parts.length ? ' — ' + parts.join('; ') : '') + '.';
  },

  async get_customer(db, user, args) {
    // ── Принимаем `query` как синоним (найдено этапом 5) ──────────────────
    // Модель и РП зовут «найди заказчика Азот» — естественный аргумент
    // `query`. Инструмент требовал строго `inn` или `name`, поэтому отвечал
    // «нужен inn или name» на осмысленную просьбу. Это ложный отказ: данных
    // хватало, не совпало только имя аргумента.
    const a0 = args || {};
    const q0 = String(a0.query || a0.q || '').trim();
    const rawInn = String((a0.inn) || '').trim();
    let inn = rawInn.replace(/\D/g, '');
    let name = String((a0.name) || (a0.customer_name) || '').trim();
    if (!inn && !name && q0) {
      // В `query` может прийти ИНН (10/12 цифр) или название.
      const digits = q0.replace(/\D/g, '');
      if (digits.length >= 10 && digits.length <= 12) inn = digits;
      else name = q0;
    }
    if (!inn && !name) return fail('NO_ARG', 'не удалось: нужен inn, name или query (ИНН либо название заказчика)');

    const colsRes = await db.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'customers'`
    );
    const have = new Set(colsRes.rows.map((r) => r.column_name));
    if (!have.size) return fail('DB_SCHEMA', 'не найдено: таблицы customers нет в этой базе');

    // Поля печатаем только те, что реально есть: «—» вместо отсутствующих
    // бессмысленно, модель начнёт уточнять несуществующее.
    const wanted = [
      'inn', 'name', 'full_name', 'kpp', 'ogrn', 'city', 'address', 'legal_address',
      'phone', 'email', 'contact_person', 'category', 'customer_score',
      'note', 'comment', 'contacts_json'
    ].filter((c) => have.has(c));
    const sel = wanted.length
      ? wanted.map((c) => 'c.' + c).join(', ')
      : 'c.*';

    const where = [];
    const params = [];
    if (inn && have.has('inn')) {
      params.push(inn);
      where.push(`regexp_replace(COALESCE(c.inn, ''), '\\D', '', 'g') = $${params.length}`);
    }
    if (name) {
      const nameCols = ['name', 'full_name'].filter((c) => have.has(c));
      if (nameCols.length) {
        params.push('%' + name + '%');
        where.push('(' + nameCols.map((c) => `c.${c} ILIKE $${params.length}`).join(' OR ') + ')');
      }
    }
    if (!where.length) return 'не удалось: в базе нет подходящего поля для поиска контрагента';

    const r = await db.query(
      `SELECT ${sel} FROM customers c
        WHERE ${where.join(' AND ')}
        ORDER BY ${have.has('id') ? 'c.id' : '1'} LIMIT 1`,
      params
    );
    const c = r.rows[0];
    if (!c) {
      return 'не найдено: контрагент ' + (inn ? 'с ИНН ' + inn : 'по названию «' + name + '»') + ' отсутствует';
    }

    const out = [];
    out.push('Контрагент: ' + firstOf(c.name, c.full_name, 'без названия'));
    out.push(line('Полное наименование', c.full_name));
    out.push(line('ИНН', c.inn));
    out.push(line('КПП', c.kpp));
    out.push(line('ОГРН', c.ogrn));
    out.push(line('Город', c.city));
    out.push(line('Адрес', firstOf(c.address, c.legal_address)));
    out.push(line('Телефон', c.phone));
    out.push(line('Email', c.email));
    out.push(line('Контактное лицо', c.contact_person));
    out.push(line('Категория', c.category));
    out.push(line('Оценка', c.customer_score));
    const tagline = firstOf(c.note, c.comment);
    out.push(line('Заметка', tagline ? tagline.slice(0, 300) : null));

    // contacts_json — свободная структура от разных импортов: печатаем
    // только то, что реально читается, без угадывания полей.
    if (c.contacts_json) {
      try {
        const parsed = typeof c.contacts_json === 'string'
          ? JSON.parse(c.contacts_json)
          : c.contacts_json;
        const list = Array.isArray(parsed) ? parsed : [];
        if (list.length) {
          out.push('\nКонтакты:');
          list.slice(0, 5).forEach((p) => {
            const label = firstOf(p.name, p.fio, p.full_name, p.contact_person);
            const tail = [firstOf(p.position, p.role), firstOf(p.phone, p.phone_number), firstOf(p.email)]
              .filter(Boolean).join(' · ');
            out.push('  · ' + (label || 'без имени') + (tail ? ' — ' + tail : ''));
          });
          if (list.length > 5) out.push('  …и ещё ' + (list.length - 5));
        }
      } catch (_) { /* мусор в JSON — не повод падать */ }
    }

    const innVal = String(firstOf(c.inn, inn) || '');

    const tCols = await db.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'tenders'`
    );
    const tHave = new Set(tCols.rows.map((x) => x.column_name));
    if (tHave.size && innVal) {
      const tSel = [
        't.id',
        tHave.has('tender_number') ? 't.tender_number' : 'NULL::text AS tender_number',
        tHave.has('tender_title') ? "left(COALESCE(t.tender_title, ''), 110) AS title" : "''::text AS title",
        tHave.has('registry_status') ? 't.registry_status' : 'NULL::text AS registry_status',
        tHave.has('tender_status') ? 't.tender_status' : 'NULL::text AS tender_status',
        tHave.has('tender_price') ? 't.tender_price AS price' : 'NULL::numeric AS price'
      ].join(', ');
      const tWhere = tHave.has('deleted_at')
        ? `t.deleted_at IS NULL AND regexp_replace(COALESCE(t.customer_inn, ''), '\\D', '', 'g') = $1`
        : `regexp_replace(COALESCE(t.customer_inn, ''), '\\D', '', 'g') = $1`;
      const tr = await db.query(
        `SELECT ${tSel} FROM tenders t WHERE ${tWhere} ORDER BY t.id DESC LIMIT 5`,
        [innVal]
      ).catch(() => ({ rows: [] }));
      if (tr.rows.length) {
        out.push('\nПоследние тендеры (' + tr.rows.length + '):');
        tr.rows.forEach((t) => out.push('  · #' + t.id
          + (t.tender_number ? ' ' + t.tender_number : '')
          + ' — ' + firstOf(t.title, 'без названия')
          + ' | ' + firstOf(t.registry_status, t.tender_status, '—')
          + (Number(t.price) > 0 ? ' | ' + money(t.price) : '')));
      } else {
        out.push('\nТендеры: не найдено');
      }
    }

    const wCols = await db.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'works'`
    );
    const wHave = new Set(wCols.rows.map((x) => x.column_name));
    if (wHave.size && innVal && wHave.has('customer_inn')) {
      const wSel = [
        'w.id',
        wHave.has('work_title') ? "left(COALESCE(w.work_title, ''), 110) AS title" : "''::text AS title",
        wHave.has('work_status') ? 'w.work_status' : 'NULL::text AS work_status'
      ].join(', ');
      const wWhere = wHave.has('deleted_at')
        ? `w.deleted_at IS NULL AND regexp_replace(COALESCE(w.customer_inn, ''), '\\D', '', 'g') = $1`
        : `regexp_replace(COALESCE(w.customer_inn, ''), '\\D', '', 'g') = $1`;
      const wr = await db.query(
        `SELECT ${wSel} FROM works w WHERE ${wWhere} ORDER BY w.id DESC LIMIT 5`,
        [innVal]
      ).catch(() => ({ rows: [] }));
      if (wr.rows.length) {
        out.push('\nПоследние работы (' + wr.rows.length + '):');
        wr.rows.forEach((w) => out.push('  · #' + w.id
          + ' ' + firstOf(w.title, 'без названия') + ' | ' + firstOf(w.work_status, '—')));
      } else {
        out.push('\nРаботы: не найдено');
      }
    }
    return clip(out.filter(Boolean).join('\n'));
  },

  /**
   * Состав бригады: staff_ids_json хранит EMPLOYEES.id (не users.id).
   * @param {object} db
   * @param {object} user
   * @param {{work_id:number}} args
   */
  /**
   * История по заказчику: прошлые тендеры, работы, звонки, письма.
   *
   * Зачем: РП часто спрашивает «мы с ними работали?» — без этого агент
   * отвечает «не знаю», хотя данные есть в трёх таблицах.
   * Ищем по ИНН, если он есть, иначе по имени (ILIKE).
   */
  async get_history(db, user, args) {
    const a0 = args || {};
    let inn = String(a0.customer_inn || '').replace(/\D/g, '');
    let name = String(a0.customer_name || '').trim();
    // ── Можно спросить историю ПО ТЕНДЕРУ (найдено этапом 5) ──────────────
    // РП зовёт «покажи прошлые тендеры этого заказчика» из карточки тендера,
    // и у модели на руках `tender_id`, а не ИНН. Инструмент требовал
    // `customer_inn`/`customer_name` и отвечал отказом на осмысленный вопрос.
    const tenderId = Number(a0.tender_id) || 0;
    if (!inn && !name && tenderId) {
      const t = (await db.query(
        'SELECT customer_inn, customer_name FROM tenders WHERE id = $1 LIMIT 1', [tenderId]
      ).catch(() => ({ rows: [] }))).rows[0];
      if (t) {
        inn = String(t.customer_inn || '').replace(/\D/g, '');
        name = String(t.customer_name || '').trim();
      }
    }
    const lim = Math.min(20, Math.max(1, Number(a0.limit) || 5));
    if (!inn && !name) {
      return 'не удалось: укажи customer_inn, customer_name или tender_id — '
        + 'без них не понять, чью историю смотреть';
    }
    const like = name ? '%' + name + '%' : null;

    const parts = [];

    // Тендеры этого заказчика.
    const tenders = await db.query(
      `SELECT id, tender_number, left(COALESCE(tender_title,''),90) AS title,
              registry_status, round(COALESCE(tender_price, 0)) AS price, deadline
         FROM tenders
        WHERE deleted_at IS NULL
          AND (($1::text <> '' AND customer_inn = $1)
               OR ($2::text IS NOT NULL AND customer_name ILIKE $2))
        ORDER BY id DESC LIMIT $3`,
      [inn, like, lim]
    ).catch(() => ({ rows: [] }));
    if (tenders.rows.length) {
      parts.push('Тендеры (' + tenders.rows.length + '):');
      tenders.rows.forEach((t) => {
        parts.push('  #' + t.id + (t.tender_number ? ' ' + t.tender_number : '')
          + ' — ' + (t.title || '—')
          + ' | ' + (t.registry_status || '—')
          + (Number(t.price) > 0 ? ' | ' + money(t.price) : ''));
      });
    }

    // Работы.
    const works = await db.query(
      `SELECT id, work_number, left(COALESCE(work_title,''),80) AS title,
              work_status, object_name
         FROM works
        WHERE ($1::text <> '' AND customer_inn = $1)
           OR ($2::text IS NOT NULL AND customer_name ILIKE $2)
        ORDER BY id DESC LIMIT $3`,
      [inn, like, lim]
    ).catch(() => ({ rows: [] }));
    if (works.rows.length) {
      parts.push('Работы (' + works.rows.length + '):');
      works.rows.forEach((w) => {
        parts.push('  #' + w.id + (w.work_number ? ' ' + w.work_number : '')
          + ' — ' + (w.title || w.object_name || '—')
          + ' | ' + (w.work_status || '—'));
      });
    }

    // Звонки: по ИНН клиента или по номеру из карточки.
    if (inn) {
      const calls = await db.query(
        `SELECT count(*)::int AS c, max(started_at) AS last
           FROM call_history WHERE client_inn = $1`,
        [inn]
      ).catch(() => ({ rows: [] }));
      const c = calls.rows[0];
      if (c && c.c > 0) {
        parts.push('Звонки: ' + c.c + ', последний ' + String(c.last || '').slice(0, 10));
      }
    }

    // Письма.
    const letters = await db.query(
      `SELECT count(*)::int AS c
         FROM correspondence
        WHERE COALESCE(deleted_at, NULL) IS NULL
          AND ($1::text <> '' AND counterparty_inn = $1
               OR $2::text IS NOT NULL AND counterparty ILIKE $2)`,
      [inn, like]
    ).catch(() => ({ rows: [] }));
    if (letters.rows[0] && letters.rows[0].c > 0) {
      parts.push('Писем в переписке: ' + letters.rows[0].c);
    }

    if (!parts.length) {
      return 'не найдено: по ' + (inn ? 'ИНН ' + inn : 'названию «' + name + '»') + ' истории нет';
    }
    return parts.join('\n');
  },

  async get_crew(db, user, args) {
    const workId = Number(args && args.work_id) || 0;
    if (!workId) return fail('NO_ARG', 'не удалось: нужен work_id');
    const wr = await db.query(
      `SELECT id, work_title, staff_ids_json FROM works WHERE id = $1 LIMIT 1`,
      [workId]
    );
    const work = wr.rows[0];
    if (!work) return 'не найдено: работы #' + workId + ' нет';

    const raw = Array.isArray(work.staff_ids_json) ? work.staff_ids_json : [];
    const ids = raw.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
    if (!ids.length) {
      return 'Бригада работы #' + workId + ' (' + firstOf(work.work_title, '—') + '): не закреплена';
    }

    const r = await db.query(
      `SELECT id, COALESCE(full_name, fio, 'без имени') AS name, position, role_tag, phone, is_active
         FROM employees WHERE id = ANY($1::int[]) ORDER BY name`,
      [ids]
    );
    if (!r.rows.length) {
      return 'не найдено: в бригаде работы #' + workId + ' указаны ID (' + ids.join(', ')
        + '), но таких сотрудников нет';
    }
    const lines = r.rows.map((e) => '· ' + e.name
      + (e.position || e.role_tag ? ' — ' + firstOf(e.position, e.role_tag) : '')
      + (e.phone ? ' | ' + e.phone : '')
      + (e.is_active === false ? ' | неактивен' : ''));
    return clip('Бригада работы #' + workId + ' (' + firstOf(work.work_title, '—') + '), '
      + r.rows.length + ' чел.:\n' + lines.join('\n'));
  },

  /**
   * Табель: отметки на объекте + этапы командировки. Два разных источника,
   * потому что дорога/ожидание — не отметки, а суточные считаются по ним.
   * @param {object} db
   * @param {object} user
   * @param {{work_id:number, employee_name?:string, from?:string, to?:string}} args
   */
  async get_timesheet(db, user, args) {
    const workId = Number(args && args.work_id) || 0;
    if (!workId) return fail('NO_ARG', 'не удалось: нужен work_id');
    const empName = String((args && args.employee_name) || '').trim();
    const from = String((args && args.from) || '').trim();
    const to = String((args && args.to) || '').trim();

    // Канон ФОТ = worker-finances.contract: checkins только completed;
    // stages — active/completed/approved/adjusted (cancelled/rejected вне суммы).
    const params = [workId];
    const conds = ["fc.work_id = $1", "fc.status = 'completed'"];
    if (empName) {
      params.push('%' + empName + '%');
      conds.push(`COALESCE(e.full_name, e.fio) ILIKE $${params.length}`);
    }
    if (from) {
      params.push(from);
      conds.push(`fc.date >= $${params.length}::date`);
    }
    if (to) {
      params.push(to);
      conds.push(`fc.date <= $${params.length}::date`);
    }

    const checkins = await db.query(
      `SELECT e.full_name, e.fio, fc.date, fc.hours_worked, fc.hours_paid,
              fc.amount_earned, fc.status
         FROM field_checkins fc
         JOIN employees e ON e.id = fc.employee_id
        WHERE ${conds.join(' AND ')}
        ORDER BY fc.date DESC, e.fio LIMIT 200`,
      params
    );

    const sParams = [workId];
    const sConds = [
      'fts.work_id = $1',
      "COALESCE(fts.status, 'active') IN ('active', 'completed', 'approved', 'adjusted')",
    ];
    if (empName) {
      sParams.push('%' + empName + '%');
      sConds.push(`COALESCE(e.full_name, e.fio) ILIKE $${sParams.length}`);
    }
    if (from) {
      sParams.push(from);
      sConds.push(`fts.date_from >= $${sParams.length}::date`);
    }
    if (to) {
      sParams.push(to);
      sConds.push(`fts.date_from <= $${sParams.length}::date`);
    }
    const stages = await db.query(
      `SELECT e.full_name, e.fio, fts.stage_type, fts.date_from,
              COALESCE(fts.days_approved, fts.days_count, 1) AS days,
              fts.amount_earned, fts.status
         FROM field_trip_stages fts
         JOIN employees e ON e.id = fts.employee_id
        WHERE ${sConds.join(' AND ')}
        ORDER BY fts.date_from DESC LIMIT 200`,
      sParams
    );

    if (!checkins.rows.length && !stages.rows.length) {
      return 'Табель работы #' + workId + (empName ? ' по «' + empName + '»' : '') + ': не найдено';
    }

    let hWork = 0;
    let hPaid = 0;
    let cEarn = 0;
    checkins.rows.forEach((c) => {
      hWork += Number(c.hours_worked) || 0;
      hPaid += Number(c.hours_paid) || 0;
      cEarn += Number(c.amount_earned) || 0;
    });
    let sDays = 0;
    let sEarn = 0;
    stages.rows.forEach((s) => {
      sDays += Number(s.days) || 0;
      sEarn += Number(s.amount_earned) || 0;
    });

    const out = [];
    out.push('Табель работы #' + workId + (empName ? ', фильтр «' + empName + '»' : '')
      + (from || to ? ', период ' + (from || '…') + '—' + (to || '…') : ''));
    out.push('Отметки: ' + checkins.rows.length + ' · часов отработано ' + num(hWork, 2)
      + ' · оплачено ' + num(hPaid, 2) + ' · начислено ' + money(cEarn));
    out.push('Этапы командировки: ' + stages.rows.length + ' · дней ' + num(sDays, 1)
      + ' · начислено ' + money(sEarn));
    out.push('');

    checkins.rows.slice(0, 15).forEach((c) => out.push('· ' + d(c.date) + ' '
      + firstOf(c.full_name, c.fio, '—')
      + ' | ' + num(c.hours_worked, 2) + '/' + num(c.hours_paid, 2) + ' ч'
      + ' | ' + money(c.amount_earned)
      + ' | ' + firstOf(c.status, '—')));
    if (checkins.rows.length > 15) out.push('…отметок ещё ' + (checkins.rows.length - 15));

    if (stages.rows.length) {
      out.push('\nЭтапы:');
      stages.rows.slice(0, 8).forEach((s) => out.push('· ' + d(s.date_from) + ' '
        + firstOf(s.full_name, s.fio, '—')
        + ' | ' + firstOf(s.stage_type, '—')
        + ' | ' + num(s.days, 1) + ' дн.'
        + ' | ' + money(s.amount_earned)
        + ' | ' + firstOf(s.status, '—')));
      if (stages.rows.length > 8) out.push('…этапов ещё ' + (stages.rows.length - 8));
    }
    return clip(out.join('\n'));
  },

  /**
   * Заработок сотрудника. Считает ТОЛЬКО worker-finances: своя формула
   * здесь разошлась бы с ведомостями и полевой частью.
   * @param {object} db
   * @param {object} user
   * @param {{employee_name:string, work_id?:number, work_name?:string}} args
   */
  async get_employee_earnings(db, user, args) {
    // ── Принимаем `employee_id` (найдено этапом 5) ───────────────────────
    // Инструмент требовал ФИО строкой, а у модели на руках часто есть только
    // id из табеля или `get_crew`. Отвечал «укажи ФИО» на вопрос с готовым
    // id — ложный отказ. Если пришёл id, читаем имя сами и идём тем же путём.
    const a0 = args || {};
    let name = String(a0.employee_name || a0.name || '').trim();
    const empId = Number(a0.employee_id) || 0;
    if (name.length < 3 && empId) {
      const row = (await db.query(
        `SELECT COALESCE(full_name, fio, '') AS nm FROM employees WHERE id = $1 LIMIT 1`,
        [empId]).catch(() => ({ rows: [] }))).rows[0];
      if (row && String(row.nm).trim().length >= 3) name = String(row.nm).trim();
      else return 'не найдено: сотрудника #' + empId + ' нет или у него не заполнено ФИО';
    }
    if (name.length < 3) {
      return fail('NO_ARG', 'не удалось: укажи ФИО (employee_name) или employee_id — минимум 3 символа в ФИО');
    }

    const emps = await db.query(
      `SELECT id, COALESCE(full_name, fio, 'без имени') AS name, position, role_tag, is_active
         FROM employees
        WHERE full_name ILIKE $1 OR fio ILIKE $1
        ORDER BY is_active DESC NULLS LAST, id LIMIT 6`,
      ['%' + name + '%']
    );
    if (!emps.rows.length) return 'не найдено: сотрудник по «' + name + '» отсутствует';

    if (emps.rows.length > 1) {
      // Угадывать однофамильца нельзя: цифры уйдут не тому человеку.
      const homonyms = emps.rows.filter((e) => e.name.toLowerCase() === name.toLowerCase());
      if (homonyms.length !== 1) {
        const lines = emps.rows.map((e) => '· #' + e.id + ' ' + e.name
          + (e.position ? ' — ' + e.position : '')
          + (e.is_active === false ? ' (неактивен)' : ''));
        return clip('Найдено несколько сотрудников по «' + name + '» — уточни ФИО полностью:\n'
          + lines.join('\n'));
      }
    }
    const emp = emps.rows.length > 1
      ? emps.rows.find((e) => e.name.toLowerCase() === name.toLowerCase())
      : emps.rows[0];

    let workId = Number(args && args.work_id) || null;
    let workNote = '';
    const workName = String((args && args.work_name) || '').trim();
    if (!workId && workName) {
      const w = await db.query(
        `SELECT id, work_title, customer_name FROM works
          WHERE deleted_at IS NULL
            AND (work_title ILIKE $1 OR customer_name ILIKE $1 OR object_name ILIKE $1)
          ORDER BY id DESC LIMIT 6`,
        ['%' + workName + '%']
      );
      if (w.rows.length === 1) {
        workId = w.rows[0].id;
      } else if (w.rows.length > 1) {
        const lines = w.rows.map((x) => '· #' + x.id + ' ' + firstOf(x.work_title, '—')
          + (x.customer_name ? ' — ' + x.customer_name : ''));
        return clip('Работ по «' + workName + '» несколько — уточни work_id:\n' + lines.join('\n'));
      } else {
        workNote = '\nРабота по «' + workName + '» не найдена — показаны все объекты сотрудника.';
      }
    }

    const fin = await workerFinances.getWorkerFinances(db, emp.id, { workId });
    if (fin && fin.error) return 'не удалось: ' + fin.error;

    const out = [];
    out.push('Сотрудник: ' + emp.name + ' (#' + emp.id
      + (emp.position ? ', ' + emp.position : '') + ')');
    out.push('Область: ' + (fin.scope && fin.scope.work_id
      ? 'работа #' + fin.scope.work_id : 'все работы'));
    out.push(line('ФОТ (начислено)', money(fin.fot)));
    out.push(line('Суточные начислено', money(fin.per_diem_accrued)));
    // Дни берём из детализации суточных: в корне агрегата этого поля нет,
    // а по by_work сумма даёт то же самое (getPerDiemDays.total_days).
    const daysTotal = (fin.per_diem_days_detail && fin.per_diem_days_detail.total_days != null)
      ? fin.per_diem_days_detail.total_days
      : (Array.isArray(fin.by_work)
        ? fin.by_work.reduce((s, w) => s + (Number(w.days_worked) || 0), 0)
        : null);
    out.push(line('Дней работы', num(daysTotal, 1)));
    out.push(line('Бонусы', money(fin.bonus_accrued)));
    out.push(line('Удержания/штрафы', money(fin.penalty)));
    out.push(line('ИТОГО заработано', money(fin.total_earned)));
    out.push(line('Выплачено (оклад)', money(fin.salary_paid)));
    out.push(line('Выплачено (суточные)', money(fin.per_diem_paid)));
    out.push(line('Выплачено (аванс)', money(fin.advance_paid)));
    out.push(line('ИТОГО выплачено', money(fin.total_paid)));
    out.push(line('К выплате', money(fin.total_pending)));

    const byWork = Array.isArray(fin.by_work) ? fin.by_work : [];
    if (byWork.length) {
      out.push('\nПо объектам (' + byWork.length + '):');
      byWork.slice(0, 10).forEach((w) => out.push('· ' + firstOf(w.work_title, 'без объекта')
        + (w.work_id ? ' #' + w.work_id : '')
        + ' | ФОТ ' + money(w.fot)
        + ' | суточные ' + money(w.per_diem_accrued)
        + ' | дней ' + num(w.days_worked, 1)
        + ' | выплачено ' + money(w.total_paid)
        + ' | к выплате ' + money(w.total_pending)));
      if (byWork.length > 10) out.push('…объектов ещё ' + (byWork.length - 10));
    }
    if (workNote) out.push(workNote);
    return clip(out.filter(Boolean).join('\n'));
  },

  /**
   * ФОТ работы из work_expenses (категория fot) + налог по ставке настроек.
   * @param {object} db
   * @param {object} user
   * @param {{work_id:number}} args
   */
  async get_fot(db, user, args) {
    const workId = Number(args && args.work_id) || 0;
    if (!workId) return fail('NO_ARG', 'не удалось: нужен work_id');

    const r = await db.query(
      `SELECT COALESCE(SUM(amount), 0) AS fot_sum, COUNT(*)::int AS rows_cnt
         FROM work_expenses
        WHERE work_id = $1 AND lower(COALESCE(category, '')) = 'fot'`,
      [workId]
    );
    const fotSum = Number(r.rows[0] && r.rows[0].fot_sum) || 0;
    const rowsCnt = Number(r.rows[0] && r.rows[0].rows_cnt) || 0;

    let taxRate = 55;
    try {
      const s = await db.query(
        `SELECT value_json FROM settings WHERE key = 'payroll_tax_rate' LIMIT 1`
      );
      if (s.rows[0] && s.rows[0].value_json != null) {
        const raw = s.rows[0].value_json;
        const v = typeof raw === 'string' ? parseFloat(JSON.parse(raw)) : parseFloat(raw);
        if (Number.isFinite(v)) taxRate = v;
      }
    } catch (_) { /* нет настройки — берём 55, как в expense-recognize */ }

    if (!rowsCnt) {
      return 'ФОТ работы #' + workId + ': не найдено. Записей категории fot в расходах нет '
        + '(возможно, табель ещё не синхронизирован).';
    }
    const tax = fotSum * taxRate / 100;
    return clip(joinLines([
      'ФОТ работы #' + workId,
      'Начислено ФОТ: ' + money(fotSum) + ' (' + rowsCnt + ' записей)',
      'Налог на ФОТ ' + num(taxRate, 2) + '%: ' + money(tax),
      'Итого с налогом: ' + money(fotSum + tax)
    ]));
  },

  /**
   * Переписка. Фильтр is_current=true обязателен: без него в выжимку
   * попадают все старые редакции одного письма и модель считает их
   * разными документами.
   * @param {object} db
   * @param {object} user
   * @param {{work_id?:number, tender_id?:number, counterparty_inn?:string}} args
   */
  async get_correspondence(db, user, args) {
    const workId = Number(args && args.work_id) || 0;
    const tenderId = Number(args && args.tender_id) || 0;
    const inn = String((args && args.counterparty_inn) || '').replace(/\D/g, '');
    if (!workId && !tenderId && !inn) {
      return fail('NO_ARG', 'не удалось: нужен work_id, tender_id или counterparty_inn');
    }

    // Набор колонок различается между контурами: V252 добавила редакции
    // (is_current) и soft delete, V475 — counterparty_inn. Запрос «наугад»
    // падает на непрокаченной базе, поэтому состав колонок читаем из схемы
    // и собираем SELECT только из существующих.
    const colsRes = await db.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'correspondence'`
    );
    const have = new Set(colsRes.rows.map((r) => r.column_name));
    const has = (c) => have.has(c);
    if (!have.size) return fail('DB_SCHEMA', 'не найдено: таблицы correspondence нет в этой базе');

    const params = [];
    const conds = [];
    if (workId && has('work_id')) { params.push(workId); conds.push(`c.work_id = $${params.length}`); }
    if (tenderId && has('tender_id')) { params.push(tenderId); conds.push(`c.tender_id = $${params.length}`); }
    if (inn) {
      if (has('counterparty_inn')) {
        params.push(inn);
        conds.push(`regexp_replace(COALESCE(c.counterparty_inn, ''), '\\D', '', 'g') = $${params.length}`);
      } else {
        return 'не удалось: в базе нет correspondence.counterparty_inn (миграция V475 не применена) — '
          + 'поиск по ИНН невозможен. Ищи по work_id или tender_id.';
      }
    }
    if (!conds.length) return 'не удалось: нет подходящего условия фильтра для этой базы';

    const sel = [
      'c.id',
      has('direction') ? 'c.direction' : 'NULL::text AS direction',
      has('date') ? 'c.date' : 'NULL::date AS date',
      has('number') ? 'c.number' : 'NULL::text AS number',
      has('status') ? 'c.status' : 'NULL::text AS status',
      has('subject') ? "left(COALESCE(c.subject, ''), 160) AS subject" : "''::text AS subject",
      has('counterparty') ? 'c.counterparty' : 'NULL::text AS counterparty',
      has('doc_type') ? 'c.doc_type' : 'NULL::text AS doc_type'
    ].join(', ');

    // Старые редакции одного письма — это не разные письма. Фильтр ставим,
    // только если колонки редакций реально есть.
    const live = [];
    if (has('is_current')) live.push('c.is_current = true');
    if (has('deleted_at')) live.push('c.deleted_at IS NULL');
    const liveWhere = live.length ? ' AND ' + live.join(' AND ') : '';

    const r = await db.query(
      `SELECT ${sel}
         FROM correspondence c
        WHERE (${conds.join(' OR ')})${liveWhere}
        ORDER BY ${has('date') ? 'c.date DESC NULLS LAST, ' : ''}c.id DESC
        LIMIT 40`,
      params
    );
    const rows = r.rows;

    const scope = [
      workId ? 'работа #' + workId : '',
      tenderId ? 'тендер #' + tenderId : '',
      inn ? 'ИНН ' + inn : ''
    ].filter(Boolean).join(', ');

    if (!rows.length) return 'Переписка (' + scope + '): не найдено';

    const lines = rows.map((c) => '· ' + d(c.date)
      + ' ' + (c.direction === 'out' || c.direction === 'outgoing' ? '→'
        : c.direction === 'in' || c.direction === 'incoming' ? '←' : '')
      + ' ' + firstOf(c.subject, 'без темы')
      + (c.number ? ' | №' + c.number : '')
      + (c.counterparty ? ' | ' + c.counterparty : '')
      + ' | ' + firstOf(c.status, '—'));

    const notes = [];
    if (!has('is_current') || !has('deleted_at')) {
      notes.push('в БД нет колонок редакций (V252 не применена) — старые редакции могут дублироваться');
    }
    const head = 'Переписка (' + scope + '), ' + rows.length + ' писем'
      + (notes.length ? '\nВНИМАНИЕ: ' + notes.join('; ') : '') + ':';
    return clip(head + '\n' + lines.join('\n'));
  },

  /**
   * Схема БД. Список таблиц — прямо из information_schema (всегда свежий).
   * Колонки — из кэша мимира, чтобы text-to-SQL и инструмент отвечали
   * одинаково; force_refresh заставляет перечитать схему заново.
   * @param {object} db
   * @param {object} user
   * @param {{table_like?:string, force_refresh?:boolean}} args
   */
  async describe_schema(db, user, args) {
    const like = String((args && args.table_like) || '').trim();
    // D-580 (WP2-2.4): фильтр по ролям — модель не должна видеть структуру
    // таблиц, которые роли не разрешены (закрытые/чужие данные).
    const roleAllowed = async (table) => {
      try {
        const acc = await mimirSchema.tableAllowedForRole(db, user, table);
        return !!(acc && acc.ok);
      } catch (_) { return true; }
    };

    if (!like) {
      const r = await db.query(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
          ORDER BY table_name`
      );
      const all = r.rows.map((x) => x.table_name);
      const names = [];
      for (const t of all) if (await roleAllowed(t)) names.push(t);
      return clip('Таблиц в public: ' + names.length + ' (разрешены вашей роли; всего в схеме '
        + all.length + ')\n' + names.join(', ')
        + '\n\nКолонки: вызови describe_schema с table_like');
    }

    const schemaText = (args && args.force_refresh)
      ? await mimirSchema.getDbSchema(db)
      : await mimirSchema.getCachedSchema(db);

    const needle = like.toLowerCase();
    const lines = String(schemaText || '').split('\n').filter((l) => {
      const table = l.split(':')[0] || '';
      return table.toLowerCase().includes(needle);
    });
    if (lines.length) {
      const kept = [];
      for (const l of lines) {
        const t = String(l.split(':')[0] || '').trim();
        if (await roleAllowed(t)) kept.push(l);
      }
      if (kept.length) {
        return clip('Колонки таблиц по «' + like + '» (' + kept.length + '):\n' + kept.join('\n'));
      }
      // Таблицы нашлись, но роли не разрешены — не раскрываем их состав.
      return 'не найдено: таблиц по «' + like + '», доступных вашей роли, нет';
    }

    // Кэш мимира исключает служебные таблицы — если таблица есть в БД,
    // но не в кэше, отвечаем по information_schema, а не «не найдено».
    const r = await db.query(
      `SELECT table_name,
              string_agg(column_name || ' ' || data_type, ', ' ORDER BY ordinal_position) AS cols
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name ILIKE $1
        GROUP BY table_name ORDER BY table_name
        LIMIT 20`,
      ['%' + like + '%']
    );
    const rows = [];
    for (const x of (r.rows || [])) if (await roleAllowed(x.table_name)) rows.push(x);
    if (!rows.length) return 'не найдено: таблиц по «' + like + '» нет';
    return clip('Колонки таблиц по «' + like + '» (' + rows.length + '):\n'
      + rows.map((x) => x.table_name + ': ' + x.cols).join('\n'));
  },

  /**
   * Задать уточняющий вопрос карточкой вариантов (этап 30, чек-лист).
   *
   * Модель сама решает, что без выбора РП она угадает (метод расчёта, НДС,
   * бригада, объект). Раньше такой вопрос уходил абзацем текста, и РП отвечал
   * свободным текстом — половина ответов не парсилась. Теперь инструмент
   * возвращает `question`-payload, роут превращает его в SSE-событие, клиент
   * рисует карточку, а выбранный `value` уходит следующим сообщением.
   *
   * Своего состояния инструмент не держит: проверяет аргументы и отдаёт
   * структуру. Это делает его безопасным для вызова вслепую.
   */
  async ask_options(db, user, args) {
    const a = args || {};
    const question = String(a.question || '').trim();
    if (!question) return fail('NO_ARG', 'не удалось: нужен текст вопроса');
    const raw = Array.isArray(a.options) ? a.options : [];
    const options = [];
    for (const o of raw.slice(0, 7)) {
      const value = String((o && o.value) || '').trim();
      const label = String((o && (o.label || o.value)) || '').trim();
      if (!value || !label) continue;
      const item = { value: value.slice(0, 200), label: label.slice(0, 200) };
      const hint = String((o && o.hint) || '').trim();
      if (hint) item.hint = hint.slice(0, 300);
      options.push(item);
    }
    if (options.length < 2) {
      return fail('NO_ARG', 'не удалось: нужно 2-7 вариантов с value и label');
    }
    if (options.length === 2 && !String(a.allow_custom === false)) {
      // Два варианта почти всегда означают «да/нет» — свой вариант не мешает.
    }
    return JSON.stringify({
      ok: true,
      kind: 'question',
      question: question.slice(0, 500),
      options,
      allow_custom: a.allow_custom !== false
    });
  },

  /**
   * SELECT по базе через mimir-schema: валидация, RBAC, лимит, таймаут.
   *
   * ── Лимит зависит от роли (этап 0н) ─────────────────────────────────────
   * Руководству (HEAD_TO, HEAD_PM, BUH, директора, админ) нужны сводки по
   * всей базе: «список тендеров за полгода» — это сотни строк. При жёстких
   * 50 агент видел обрезанную выборку и отвечал «данных мало», хотя они есть.
   * Для остальных остаётся 50 — расширять выдачу всем нельзя.
   *
   * Показываем всё равно 40 строк: остальное модель не прочитает, а токены
   * сгорят. Полная выборка идёт в отчёт (`make_report_any`), а не в промпт.
   *
   * @param {object} db
   * @param {object} user
   * @param {{sql:string, reason:string}} args
   */
  async query_data(db, user, args) {
    const sql = String((args && args.sql) || '').trim();
    const reason = String((args && args.reason) || '').trim();
    if (!sql) return 'не удалось: пустой SQL';
    if (!reason) return fail('NO_ARG', 'не удалось: укажи reason — зачем запрос (он идёт в журнал)');

    const full = seesAllObjects(user);
    const rows = await mimirSchema.executeSafeSQL(db, sql, user, {
      maxRows: full ? 2000 : 50
    });
    if (!rows || !rows.length) return 'Запрос выполнен, строк нет (0).';

    // ── Пагинация вместо «первые 40» (15.12.2026) ──────────────────────
    // Было: показываем 40 строк и точка. Модель не знала, что есть ещё, и
    // отвечала «данных мало» либо листала запрос по кругу (22 повтора
    // query_data в одном ходе беседы 1272). Теперь лимит и смещение
    // задаются явно, и в ответе есть точное число строк и адрес продолжения.
    const wantLimit = Math.min(200, Math.max(1, Number(args && args.limit) || 100));
    const skip = Math.max(0, Number(args && args.offset) || 0);
    const shown = rows.slice(skip, skip + wantLimit);
    const body = mimirSchema.formatSQLResults(shown);
    const shownTo = skip + shown.length;
    return clip('Всего строк: ' + rows.length
      + ', показано ' + shown.length
      + (skip ? ' с позиции ' + skip : '')
      + (rows.length > shownTo
        ? '\n…[не конец: продолжение — query_data(sql=тот же запрос, offset=' + shownTo + ')]'
          + '\nПолный Excel — ОДИН вызов export_query_xlsx(sql=тот же SELECT). '
          + 'Не листай query_data и не копируй строки в write_agent_file.'
        : '')
      + '\nПричина: ' + reason + '\n' + body, MAX_DOC_OUT);
  },

  /**
   * SELECT → xlsx на сервере (10.12.2026, conv 1267).
   *
   * ДЕФЕКТ: «выгрузи в Excel» модель гоняла query_data страницами (лимит
   * показа ~40 строк / 3 тыс. симв.), упиралась в TOOL_ITERATIONS=20 и
   * отвечала «файл соберу в следующем сообщении». Данные уже были в БД —
   * не хватало моста «SQL → файл» без прогона строк через контекст модели.
   */
  async export_query_xlsx(db, user, args) {
    const a = args || {};
    const sql = String(a.sql || '').trim();
    const reason = String(a.reason || '').trim();
    if (!sql) return fail('NO_ARG', 'не удалось: пустой SQL');
    if (!reason) return fail('NO_ARG', 'не удалось: укажи reason — зачем выгрузка');

    const uid = Number(user && user.id) || 0;
    if (!uid) return fail('NO_ACCESS', 'не удалось: не определён пользователь');

    const full = seesAllObjects(user);
    const maxRows = full ? 5000 : 2000;
    let rows;
    try {
      rows = await mimirSchema.executeSafeSQL(db, sql, user, { maxRows: maxRows });
    } catch (e) {
      return fail('DB_QUERY', 'не удалось: SQL не выполнен — '
        + String(e && e.message ? e.message : e).slice(0, 240));
    }
    if (!rows || !rows.length) {
      return 'Запрос выполнен, строк 0 — файл не создаю. Проверь фильтры SQL.';
    }

    const cols = Object.keys(rows[0]);
    const table = [cols].concat(rows.map((r) => cols.map((c) => {
      const v = r[c];
      if (v == null) return '';
      if (v instanceof Date) return v.toISOString().slice(0, 10);
      if (typeof v === 'object') {
        try { return JSON.stringify(v); } catch (_) { return String(v); }
      }
      return v;
    })));

    const title = String(a.title || a.path || 'выгрузка').replace(/\.xlsx$/i, '').trim()
      || 'выгрузка';
    const safeName = title.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) + '.xlsx';
    const pathName = String(a.path || safeName).trim() || safeName;
    const files = require('./agent-file-tools');
    const res = await files.writeAgentFile(uid, {
      path: pathName.endsWith('.xlsx') ? pathName : (pathName + '.xlsx'),
      rows: table,
      sheet: String(a.sheet || 'Данные').slice(0, 31),
      overwrite: true
    });
    const attached = await attachChangedAgentFile(db, user, a, res);
    const head = 'Excel: ' + table.length + ' строк (с шапкой), колонок '
      + cols.length + '. Причина: ' + reason.slice(0, 160);
    if (typeof attached === 'string') {
      try {
        const parsed = JSON.parse(attached);
        if (parsed && typeof parsed === 'object') {
          parsed.message = head + (parsed.message ? (' ' + parsed.message) : '');
          parsed.rows = table.length - 1;
          parsed.columns = cols;
          return JSON.stringify(parsed);
        }
      } catch (_) { /* текст */ }
      return head + '\n' + attached;
    }
    return head;
  },

  /**
   * Веб-поиск через провайдера. Нужен для норм и характеристик, а не для
   * поиска внутренних данных — те только в БД.
   * @param {object} db
   * @param {object} user
   * @param {{query:string}} args
   */
  async web_search(db, user, args) {
    const query = String((args && args.query) || '').trim();
    if (query.length < 3) return 'не удалось: слишком короткий запрос';
    const text = String(await aiProvider.executeWebSearch(query) || '').trim();
    if (!text) return 'не найдено: поиск ничего не вернул по «' + query + '»';
    // Провайдер сообщает о своих сбоях строкой в квадратных скобках
    // («[пустой ответ…]», «[Ошибка поиска: …]»). Это НЕ выдача: если отдать
    // её как результат, модель решит, что по теме ничего нет, и начнёт
    // додумывать нормы. Помечаем как отказ.
    if (/^\[/.test(text)) {
      return 'не удалось: ' + text.replace(/^\[|\]$/g, '') + ' (запрос: ' + query + ')';
    }
    return clip(text);
  },

  // ═════════════════════════════════════════════════════════════════════════
  // WRITE-ИНСТРУМЕНТЫ С РЕАЛЬНЫМ ИСПОЛНЕНИЕМ (F-3, 18.11.2026)
  // ═════════════════════════════════════════════════════════════════════════

  /**
   * Запуск полного разбора — тем же конвейером, что в карточке.
   *
   * ── Почему так (18.11.2026) ────────────────────────────────────────────
   * Раньше здесь был только `analyze-job.beginAnalyze`: он помечал сессию
   * running и выходил. Реальный разбор (модель, объёмы, нормы, МТР) жил в
   * `POST /stage/analyze`, поэтому агент говорил «Анализ запущен», позиций
   * оставалось 0, а `isStale` снимал флаг через 45 минут.
   *
   * Теперь тело разбора вынесено в `analyze-runner.runAnalyze` — его зовут
   * ОБА пути. Job-lock берём тем же `beginAnalyze`, поэтому второй
   * параллельный запуск получает конфликт, а не два разбора.
   *
   * `runAnalyze` вызывается БЕЗ await: разбор идёт минуты и держать
   * агентский ход открытым нельзя. Позиции доедут в фоне, РП спросит
   * «ну что?» — агент прочитает `get_analysis`.
   *
   * @param {object} db
   * @param {object} user
   * @param {{session_uid?:string, tender_id?:number, pre_tender_id?:number}} args
   */
  async run_analysis(db, user, args) {
    const a = args || {};
    let uid = String(a.session_uid || '').trim();

    // session_uid может не прийти — модель знает только тендер. Ищем
    // последнюю сессию по объекту: это ровно та, которую откроет РП.
    if (!uid) {
      const tenderId = Number(a.tender_id) || 0;
      const preId = Number(a.pre_tender_id) || 0;
      if (!tenderId && !preId) {
        return fail('NO_ARG', 'не удалось: нужен session_uid либо tender_id / pre_tender_id');
      }
      const found = await db.query(
        tenderId
          ? `SELECT session_uid FROM tkp_quick_sessions
              WHERE tender_id = $1 ORDER BY id DESC LIMIT 1`
          : `SELECT session_uid FROM tkp_quick_sessions
              WHERE pre_tender_id = $1 ORDER BY id DESC LIMIT 1`,
        [tenderId || preId]
      ).catch(() => ({ rows: [] }));
      if (!found.rows[0]) {
        // ── Сессия создаётся сама (01.12.2026, пункт 1 заказчика) ────────
        // ДЕФЕКТ по переписке: «по заявке #1030 нет сессии разбора — сначала
        // создайте её в карточке» (msg 2703, 2708). Инструмента создания не
        // было вовсе, цепочка заявка→сессия→смета→ТКП рвалась на первом шаге.
        // Теперь: есть заявка или тендер — сессию создаём здесь же.
        const created = await ensureAnalysisSession(db, user, {
          tenderId, preTenderId: preId, subject: a.subject,
        });
        if (!created.ok) {
          return 'не удалось: сессия разбора не создана — ' + created.error;
        }
        uid = created.session_uid;
      } else {
        uid = String(found.rows[0].session_uid);
      }
    }

    // Права: написано, что можно, — проверяем ДО изменения состояния.
    const acc = await assertSessionWrite(db, user, uid);
    if (!acc.ok) return acc.code === 404
      ? 'не найдено: ' + acc.error
      : 'не удалось: нет доступа — ' + acc.error;

    // ── Реальный разбор, а не только флаг (18.11.2026) ────────────────────
    // Раньше здесь был один `beginAnalyze`: он помечал `_analyze_job` как
    // running и всё. Позиций оставалось 0, а через 45 минут `isStale` снимал
    // флаг — агент говорил «Анализ запущен» и не запускал ничего.
    // Теперь зовём ТОТ ЖЕ конвейер, что и POST /stage/analyze.
    const analyzeJob = require('./analyze-job');
    const { runAnalyze } = require('./analyze-runner');

    // Job lock как в роуте: без него два одновременных разбора затрут друг друга.
    let began;
    try {
      began = await analyzeJob.beginAnalyze(db, uid);
    } catch (e) {
      return 'не удалось: анализ не запущен — ' + (e && e.message ? e.message : 'ошибка БД');
    }
    if (began && began.conflict) {
      // Не ошибка: разбор уже идёт. Врать «запущен» нельзя — РП ждал бы
      // финиша, которого в этом ходе не будет.
      return JSON.stringify({
        ok: true,
        already_running: true,
        session_uid: uid,
        message: 'Анализ уже идёт — откройте карточку разбора, прогресс подхватится'
      });
    }
    if (!began || !began.ok) {
      const why = (began && began.error) || 'неизвестная причина';
      if (why === 'session_not_found') {
        return 'не найдено: сессия ' + uid + ' отсутствует';
      }
      return 'не удалось: анализ не запущен — ' + why;
    }

    // Строку сессии читаем для передачи в сервис: сервис не ходит в роут
    // за данными, всё нужное приходит аргументами.
    const sessRow = (await db.query(
      'SELECT * FROM tkp_quick_sessions WHERE session_uid = $1', [uid]
    )).rows[0];
    if (!sessRow) {
      try { await analyzeJob.finishAnalyze(db, uid, { error: 'session_not_found' }); } catch (_) {}
      return 'не найдено: сессия ' + uid + ' отсутствует';
    }

    // ЗАПУСКАЕМ РАЗБОР ПО-НАСТОЯЩЕМУ.
    // Без await: агентский цикл не должен висеть минутами — модель получит
    // ответ «запущено», а разбор доедет в фоне и запишет позиции в сессию.
    // `finishJob` по умолчанию true: сервис сам закроет job и обновит карточку.
    runAnalyze(db, {
      sessionUid: uid,
      session: sessRow,
      body: {},
      log: console,
      onProgress: null
    }).then((r) => {
      if (!r || !r.ok) console.error('[mimir] analyze failed:', r && r.error);
    }).catch((e) => console.error('[mimir] analyze crashed:', e));

    return JSON.stringify({
      ok: true,
      session_uid: uid,
      started: true,
      // Формулировка без «откройте карточку»: по переписке именно она гнала
      // РП прочь из чата (msg 2666, 2673, 2754, 2777 — четыре раза подряд).
      // Результат агент получит сам: после завершения фонового разбора
      // chat_api подставит `get_analysis` в контекст следующего хода.
      message: 'Разбор запущен. Позиции придут сюда же, в чат, через 1-3 минуты — '
        + 'спрашивать статус можно вопросом «как разбор?», карточку открывать не нужно.'
    });
  },

  /**
   * Создать сессию разбора по заявке или тендеру (пункт 1 заказчика).
   *
   * Нужен, когда объекта ещё нет в цепочке: «создай ТКП без анализа» → нужна
   * сессия → её не было ни в карточке, ни в чате.
   */
  async create_analysis_session(db, user, args) {
    const a = args || {};
    const tenderId = Number(a.tender_id) || 0;
    const preId = Number(a.pre_tender_id) || 0;
    if (!tenderId && !preId) {
      return fail('NO_ARG', 'не удалось: нужен tender_id или pre_tender_id — по какому объекту разбор');
    }
    const res = await ensureAnalysisSession(db, user, {
      tenderId, preTenderId: preId, subject: a.subject,
    });
    if (!res.ok) return 'не удалось: сессия не создана — ' + res.error;
    return JSON.stringify({
      ok: true,
      session_uid: res.session_uid,
      created: !!res.created,
      message: res.created
        ? 'Сессия разбора создана. Дальше: run_analysis или заполнить ДВ вручную.'
        : 'Сессия уже была — используем её.',
    });
  },

  /**
   * Правка позиции ДВ.
   *
   * Путь тот же, что у `POST /sessions/:uid/stage/patch`:
   *   `applyPositionPatch` (white-list полей + пересборка problems) →
   *   `saveStage` (normalizeState + stage_version + 1 + optimistic lock).
   * Своя копия логики запрещена: тогда правки из чата и из модалки
   * разъедутся по составу разрешённых полей и по пересчёту блокировок.
   *
   * @param {object} db
   * @param {object} user
   * @param {{session_uid:string, position_id:string, patch:object}} args
   */
  async patch_position(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    const positionId = String(a.position_id == null ? '' : a.position_id).trim();
    const patch = (a.patch && typeof a.patch === 'object' && !Array.isArray(a.patch))
      ? a.patch : null;
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    if (!positionId) return fail('NO_ARG', 'не удалось: нужен position_id');
    if (!patch || !Object.keys(patch).length) {
      return 'не удалось: patch пустой — нечего менять';
    }

    // ── Неизвестные ключи патча (дефект 18.11.2026) ──────────────────────
    // На скриншоте РП модель прислала патч с РУССКИМИ ключами:
    //   {"объем":4000,"единица":"U-трубок","часы":288,"технология":"…"}
    // `applyPositionPatch` читает allow-лист с английскими именами
    // (volume/unit/hours/technology), поэтому каждое поле молча
    // отбрасывалось. Функция ничего не меняла, но возвращала
    // «Позиция обновлена» — РП видел успех при неизменённой ведомости.
    // Это тот же класс вранья, что и пустой блок проверки прав.
    //
    // Теперь: переводим известные русские синонимы в служебные имена, а на
    // то, что перевести не удалось, отвечаем честным отказом со списком
    // допустимых полей. Молча терять данные нельзя.
    const PATCH_ALIASES = {
      объем: 'volume', объём: 'volume', v: 'volume',
      единица: 'unit', единица_измерения: 'unit',
      часы: 'hours', трудоемкость: 'hours', трудоёмкость: 'hours',
      технология: 'technology',
      метод: 'method_code', метод_очистки: 'method_code',
      оборудование: 'tech_equip',
      примечание: 'rp_note', примечание_рп: 'rp_note',
      категория: 'category_code',
      загрязнение: 'fouling',
      толщина: 'thickness_mm', плотность: 'density_t_m3',
      диаметр: 'dn_mm', длина: 'length_m',
      люди: 'people', человек: 'people',
      дни: 'days', срок: 'days',
      // Карточка анализа 10.12.2026: даты строки + пометка гарант.
      дата_начала: 'period_start', начало: 'period_start', старт: 'period_start',
      дата_конца: 'period_end', конец: 'period_end', финиш: 'period_end',
      гарант: 'is_warranty', гарантия: 'is_warranty', is_warranty: 'is_warranty',
      заезд: 'visit_id'
    };
    const normalizedPatch = {};
    const unknownKeys = [];
    for (const k of Object.keys(patch)) {
      const key = String(k).trim();
      const low = key.toLowerCase();
      if (PATCH_ALIASES[low]) {
        normalizedPatch[PATCH_ALIASES[low]] = patch[k];
      // ── Английский ключ пропускаем как есть (этап 7, найдено на проде) ───
      // Было `/^[a-z_]+$/` — БЕЗ цифр. Поэтому `density_t_m3` и
      // `area_per_plate_m2` не проходили: в именах есть 3 и 2. Отказ звучал
      // «неизвестные поля», хотя оба поля есть в allow-листе сервиса —
      // РП не мог поправить плотность и площадь пластины.
      // Теперь цифры разрешены (кроме первого символа).
      } else if (/^[a-z][a-z0-9_]*$/i.test(key)) {
        normalizedPatch[key] = patch[k];
      } else {
        unknownKeys.push(key);
      }
    }
    if (unknownKeys.length) {
      return 'не удалось: неизвестные поля патча — ' + unknownKeys.join(', ')
        + '. Допустимо: объём, единица, часы, даты (дата_начала/дата_конца), '
        + 'гарант, технология, метод, оборудование, примечание, категория, '
        + 'загрязнение, люди, дни.';
    }
    // Пустой после нормализации — значит прислали только нераспознанное.
    if (!Object.keys(normalizedPatch).length) {
      return 'не удалось: в патче нет ни одного понятного поля. '
        + 'Допустимо: объём, единица, часы, даты, гарант, технология, метод, оборудование, примечание.';
    }

    // Права на сессию: session_uid приходит от модели, а не от РП.
    const acc = await assertSessionWrite(db, user, uid);
    if (!acc.ok) {
      return acc.code === 404 ? 'не найдено: ' + acc.error : 'не удалось: нет доступа — ' + acc.error;
    }

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try {
      cur = await stageSvc.loadStage(db, uid);
    } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не читается');
    }

    // ── Нормализация ID позиции (пакет F / аудит 1213) ────────────────────
    // Число `1`, «поз.1» и составные `p1_pump` → реальный id через
    // resolvePositionRef. Раньше искали только точный `p1` и ломались на
    // составных id.
    const positions0 = (cur.state && cur.state.positions) || [];
    const resolvedPos = resolvePositionRef(positions0, positionId);
    const resolvedId = resolvedPos && resolvedPos.id
      ? String(resolvedPos.id)
      : positionId;

    let state;
    try {
      state = stageSvc.applyPositionPatch(cur.state, resolvedId, normalizedPatch);
    } catch (e) {
      // 404 из applyPositionPatch — позиции нет. Отдаём список id, чтобы
      // модель не гадала и не звала тот же id второй раз.
      if (Number(e && e.statusCode) === 404) {
        const list = ((cur.state && cur.state.positions) || []).slice(0, 25);
        const ids = list.map((p) => String(p && p.id)).filter(Boolean);
        // Показываем и наименование: «p1 — Трубка U-20» понятнее, чем «p1».
        const pretty = list.slice(0, 6).map((p) => String(p && p.id)
          + (p && p.name ? ' — ' + String(p.name).slice(0, 40) : '')).join('; ');
        return 'не удалось: позиции «' + positionId + '» нет в ведомости. '
          + (ids.length
            ? 'Есть: ' + pretty + (ids.length > 6 ? ' и ещё ' + (ids.length - 6) : '')
            : 'Ведомость пуста — сначала запустите анализ.');
      }
      return 'не удалось: правка не применена — ' + (e && e.message ? e.message : 'ошибка');
    }

    let saved;
    try {
      saved = await stageSvc.saveStage(db, uid, {
        stage: cur.stage,
        state
        // expected_version НЕ передаём: правка идёт от только что прочитанной
        // версии, а вторая вкладка получит 409 и перечитает состояние. Явный
        // expected_version из аргументов модели был бы подделкой лока.
      });
    } catch (e) {
      return 'не удалось: правка не сохранена — ' + (e && e.message ? e.message : 'ошибка БД');
    }

    const cardSync = await syncDraftFromStage(db, user, {
      tenderId: cur.tender_id, sessionUid: uid, state: saved.state
    });

    const positions = (saved.state && saved.state.positions) || [];
    const changed = positions.find((p) => String(p && p.id) === resolvedId) || null;
    // Σ mh — по всей ведомости, а не по позиции: модель должна видеть, что
    // правка объёма сдвинула общую трудоёмкость, иначе будет считать старое.
    const totalMh = positions.reduce((s, p) => s + (Number(p && p.mh) || 0), 0);

    return JSON.stringify({
      ok: true,
      session_uid: uid,
      version: saved.version,
      card_synced: cardSync.synced,
      position: changed ? {
        id: changed.id,
        name: changed.name || null,
        volume: changed.volume != null ? changed.volume : null,
        unit: changed.unit || null,
        mh: Number(changed.mh) || null,
        people: Number(changed.people) || null,
        days: Number(changed.days) || null,
        problems: Array.isArray(changed.problems) ? changed.problems : []
      } : null,
      total_mh: Math.round(totalMh * 100) / 100,
      message: 'Позиция обновлена'
        + (cardSync.synced ? ' · карточка: ' + cardSync.synced + ' поз.' : '')
        + (cardSync.error ? ' · карточка не синхронизирована: ' + cardSync.error : '')
    });
  },

  /**
   * Массовая правка позиций ДВ — одна транзакция на всю пачку.
   *
   * ── Зачем (этап 0ж, 23.11.2026) ─────────────────────────────────────────
   * `patch_position` принимает ОДНУ позицию, а `TOOL_ITERATIONS = 8`.
   * На 12 позициях агент успевал поправить 8 и останавливался — РП видел
   * половину работы и не понимал, почему остальные не тронуты. Плюс каждая
   * правка плодила свою версию этапа (28, 29, 30...) и свою карточку
   * подтверждения.
   *
   * Теперь: один вызов = одна версия = одна карточка «Изменить 8 позиций».
   *
   * @param {object} db
   * @param {object} user
   * @param {{session_uid:string, patches:Array<{position_id:string, patch:object}>}} args
   */
  async patch_positions(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    const patches = Array.isArray(a.patches) ? a.patches : null;
    if (!patches || !patches.length) {
      return fail('NO_ARG', 'не удалось: нужен массив patches [{position_id, patch}]');
    }
    if (patches.length > 100) {
      return 'не удалось: слишком много позиций за раз (' + patches.length + '), максимум 100';
    }

    const acc = await assertSessionWrite(db, user, uid);
    if (!acc.ok) {
      return acc.code === 404 ? 'не найдено: ' + acc.error : 'не удалось: нет доступа — ' + acc.error;
    }

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try {
      cur = await stageSvc.loadStage(db, uid);
    } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не читается');
    }

    // Тот же словарь русских ключей, что у patch_position.
    const PATCH_ALIASES = {
      объем: 'volume', объём: 'volume',
      единица: 'unit', единица_измерения: 'unit',
      часы: 'hours', трудоемкость: 'hours', трудоёмкость: 'hours',
      технология: 'technology',
      метод: 'method_code', метод_очистки: 'method_code',
      оборудование: 'tech_equip',
      примечание: 'rp_note', примечание_рп: 'rp_note',
      категория: 'category_code',
      загрязнение: 'fouling',
      люди: 'people', человек: 'people',
      дни: 'days', срок: 'days',
      дата_начала: 'period_start', начало: 'period_start', старт: 'period_start',
      дата_конца: 'period_end', конец: 'period_end', финиш: 'period_end',
      гарант: 'is_warranty', гарантия: 'is_warranty',
      заезд: 'visit_id'
    };
    const normPatch = (patch) => {
      const out = {};
      for (const k of Object.keys(patch || {})) {
        const low = String(k).trim().toLowerCase();
        if (PATCH_ALIASES[low]) out[PATCH_ALIASES[low]] = patch[k];
        else out[String(k).trim()] = patch[k];
      }
      return out;
    };

    let state = cur.state;
    const applied = [];
    const failed = [];

    for (const item of patches) {
      const pid = String(item && item.position_id != null ? item.position_id : '').trim();
      if (!pid) { failed.push({ position_id: null, error: 'нет position_id' }); continue; }

      const positions = (state && state.positions) || [];
      const hit = resolvePositionRef(positions, pid);
      const resolved = hit && hit.id ? String(hit.id) : pid;

      try {
        state = stageSvc.applyPositionPatch(state, resolved, normPatch(item.patch));
        const pos = (state.positions || []).find((p) => String(p && p.id) === resolved);
        applied.push({
          position_id: resolved,
          mh: pos ? (Number(pos.mh) || null) : null,
          volume: pos ? (Number(pos.volume) || null) : null
        });
      } catch (e) {
        failed.push({ position_id: pid, error: (e && e.message) || 'ошибка' });
      }
    }

    if (!applied.length) {
      return 'не удалось: ни одна позиция не изменена — ' + JSON.stringify(failed.slice(0, 5));
    }

    let saved;
    try {
      saved = await stageSvc.saveStage(db, uid, { stage: cur.stage, state });
    } catch (e) {
      return 'не удалось: правка не сохранена — ' + (e && e.message ? e.message : 'ошибка БД');
    }

    const cardSync = await syncDraftFromStage(db, user, {
      tenderId: cur.tender_id, sessionUid: uid, state: saved.state
    });

    const all = (saved.state && saved.state.positions) || [];
    const totalMh = all.reduce((s, p) => s + (Number(p && p.mh) || 0), 0);

    return JSON.stringify({
      ok: true,
      session_uid: uid,
      version: saved.version,
      changed: applied.length,
      failed: failed.length ? failed : undefined,
      card_synced: cardSync.synced,
      total_mh: Math.round(totalMh * 100) / 100,
      message: 'Изменено позиций: ' + applied.length
        + (failed.length ? ', не удалось: ' + failed.length : '')
        + (cardSync.synced ? ' · карточка: ' + cardSync.synced + ' поз.' : '')
        + (cardSync.error ? ' · карточка не синхронизирована: ' + cardSync.error : '')
    });
  },

  /**
   * Сборка сметы по сессии.
   *
   * ── Откуда берутся деньги ───────────────────────────────────────────────
   * Первый путь — пересобрать `asgard_v1` из плана просчёта (`stage_state.calc`):
   * бригада → `rp-tech-plan.applyToSmeta` → `asgard-smeta.recalcAsgardSmeta`.
   * Это тот же движок, что считает смету в карточке, поэтому цифры сходятся.
   *
   * Второй путь — если плана нет, но смета уже лежала в сессии: читаем
   * `estimate_draft` и отдаём его итоги (пересчитывать нечего — драфт мог
   * быть собран моделью, и пересборка «на глаз» дала бы другие деньги).
   *
   * Ничего не выдумываем: нет ни плана, ни драфта — честный отказ.
   *
   * @param {object} db
   * @param {object} user
   * @param {{session_uid:string}} args
   */
  async run_calc(db, user, args) {
    const uid = String((args && args.session_uid) || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');

    // Права на сессию: читать смету чужого просчёта через чат нельзя.
    const acc = await assertSessionWrite(db, user, uid);
    if (!acc.ok) {
      return acc.code === 404 ? 'не найдено: ' + acc.error : 'не удалось: нет доступа — ' + acc.error;
    }

    // ── Стадия и пробелы: смета только в просчёте (канон 04.12.2026) ──────
    // Раньше проверялись только права, и «посчитай» на открытом анализе
    // (stage=dv/tech/decision) собирало смету по незавершённому разбору.
    const gate = await assertCalcStage(db, uid);
    if (!gate.ok) return gate.message;

    let sess;
    try {
      const r = await db.query(
        `SELECT session_uid, tender_id, stage, stage_state, estimate_draft, stage_version
           FROM tkp_quick_sessions WHERE session_uid = $1 LIMIT 1`,
        [uid]
      );
      sess = r.rows[0];
    } catch (e) {
      return 'не удалось: сессия не прочитана — ' + (e && e.message ? e.message : 'ошибка БД');
    }
    if (!sess) return 'не найдено: сессия ' + uid + ' отсутствует';

    const st = (sess.stage_state && typeof sess.stage_state === 'object') ? sess.stage_state : {};
    // ── ДЕФЕКТ 02.12.2026: run_calc не видел план из edit_plan ────────────
    // `edit_plan` пишет план в `state.calc_plan` (объект: max_crews,
    // period_days, shifts_per_day), а `run_calc` читал ТОЛЬКО `state.calc.crew`.
    // Из-за этого цепочка «задай план → посчитай → отдай Excel» ломалась:
    // `edit_plan` отвечал ok, а `run_calc` следом говорил «в сессии нет ни
    // плана просчёта, ни черновика». РП не мог получить смету вообще.
    //
    // Теперь план берём из любого места, где он может лежать, и переносим
    // его в `calc` для движка. Приоритет — фактический расчёт (`calc`),
    // затем явный план (`calc_plan` / `plan`).
    const calc = (st.calc && typeof st.calc === 'object') ? st.calc : {};
    const planObj = (st.calc_plan && typeof st.calc_plan === 'object') ? st.calc_plan
      : ((st.plan && typeof st.plan === 'object') ? st.plan : {});
    // Поля плана подставляем только там, где в `calc` пусто: не перетираем
    // посчитанные движком значения.
    for (const k of ['work_days', 'shifts_per_day', 'shift_hours', 'trip_count']) {
      const fromPlan = { work_days: 'period_days' }[k] || k;
      if (calc[k] == null && planObj[fromPlan] != null) calc[k] = planObj[fromPlan];
    }
    // Бригада: из плана её взять нельзя (там только число бригад), поэтому
    // если `calc.crew` пуст — используем `state.crew.roles` из анализа.
    if (!Array.isArray(calc.crew) || !calc.crew.length) {
      const stCrew = (st.crew && typeof st.crew === 'object') ? st.crew : {};
      if (Array.isArray(stCrew.roles) && stCrew.roles.length) calc.crew = stCrew.roles;
    }
    if (calc.crews == null && planObj.max_crews != null) calc.crews = planObj.max_crews;
    const planCrew = Array.isArray(calc.crew) ? calc.crew : [];
    const dvPositions = Array.isArray(st.positions) ? st.positions : [];

    let smeta = null;
    let source = null;

    // ── Путь 1: план есть → пересобираем движком ──────────────────────────
    if (planCrew.length && dvPositions.length) {
      try {
        const workNorms = require('./work-norms');
        let settings = {};
        try {
          const globals = await workNorms.loadGlobals(db);
          settings = workNorms.globalsToCalcSettings(globals.map) || {};
        } catch (_) { /* дефолты движка подставятся сами */ }

        const workDays = Number(calc.work_days) || null;
        const params = Object.assign({}, settings);

        // ── Финансовые настройки из estimate_draft (дефект 24.11.2026) ────
        // `edit_finance` меняет маржу/наценку/накладные/налог и пишет их в
        // `estimate_draft.params`. А `run_calc` собирал params только из
        // глобальных настроек и `calc`, поэтому правка ТЕРЯЛАСЬ: РП менял
        // маржу на 60 %, `get_smeta` показывал новую цену, а повторный
        // `run_calc` возвращал старую — «финансы обновлены», но цена прежняя.
        //
        // Переносим финансовые ключи из черновика. Структурные (work_days,
        // смены, часы) намеренно НЕ берём из черновика: их источник — план
        // просчёта в `calc`, и перетирать его чужой копией нельзя.
        let draftParams = null;
        try {
          let ed = sess.estimate_draft;
          if (typeof ed === 'string') ed = JSON.parse(ed);
          if (ed && typeof ed === 'object' && ed.params && typeof ed.params === 'object') {
            draftParams = ed.params;
          }
        } catch (_) { draftParams = null; }

        const FIN_KEYS = [
          'margin_pct', 'markup', 'markup_chosen', 'material_markup',
          'overhead', 'overhead_pct', 'income_tax', 'tax_rate', 'discount'
        ];
        if (draftParams) {
          for (const k of FIN_KEYS) {
            if (draftParams[k] != null) params[k] = draftParams[k];
          }
          // `markup_chosen` без наценки бессмысленен и ломает ступенчатый
          // подбор движка — переносим только парой.
          if (draftParams.markup == null) delete params.markup_chosen;
        }

        if (workDays) params.work_days = Math.max(1, Math.round(workDays));
        if (!params.shifts_per_day) params.shifts_per_day = Number(calc.shifts_per_day) || 2;
        if (!params.shift_hours) params.shift_hours = Number(calc.shift_hours) || 12;
        const manHours = Number(calc.man_hours) || 0;
        if (manHours > 0) params.man_hours = manHours;
        const tripCount = Number(calc.trip_count) || 0;
        if (tripCount > 0) params.trip_count = tripCount;

        // Перечень работ: объём задаёт срок, поэтому позиции ДВ обязательны.
        // Поля берём из ДВ, а не из плана: там объём и единица — факт.
        const byId = new Map();
        dvPositions.forEach((p) => {
          if (!p) return;
          if (p.id != null) byId.set(String(p.id), p);
          if (p.position_id != null) byId.set(String(p.position_id), p);
        });
        const works = (Array.isArray(calc.positions) ? calc.positions : []).map((c) => {
          const dv = byId.get(String(c && c.position_id)) || {};
          return {
            name: c && c.name ? c.name : (dv.name || 'Работа'),
            unit: dv.unit || null,
            volume: Number(dv.volume) || null,
            people: Number(c && c.people) || null,
            days: Number(c && c.days) || null,
            norm_code: (dv.norm && dv.norm.code) || null,
            volume_source: dv.volume_source || null,
            approved: !!(c && c.approved)
          };
        });

        const meta = {
          template: 'asgard_v1',
          params,
          crew: planCrew,
          mtr: resolveSessionMtr(st, calc).mtr,
          works,
          schedule: {
            duration_days: workDays,
            crews: Number(calc.crews) || 1,
            shifts_per_day: params.shifts_per_day,
            shift_hours: params.shift_hours,
            trip_count: Number(params.trip_count) || 1
          },
          meta: { work_duration_days: workDays, crews: Number(calc.crews) || 1 },
          filled_by: 'mimir_chat',
          updated_at: new Date().toISOString()
        };

        const asgardSmeta = require('./asgard-smeta');
        smeta = asgardSmeta.recalcAsgardSmeta(meta);
        // Второй проход (`rp-tech-plan.applyToSmeta`) здесь не нужен: crew и
        // mtr уже в meta, и recalc строит из них секции A и F. Повторный
        // вызов пересобрал бы те же строки, но с другим порядком входов —
        // а расхождение в копейку тут равно «две разные сметы».
        source = 'calc_plan';
      } catch (e) {
        smeta = null;
      }
    }

    // ── Путь 2: плана нет — отдаём сохранённый черновик ──────────────────
    if (!smeta && sess.estimate_draft && typeof sess.estimate_draft === 'object') {
      smeta = sess.estimate_draft;
      source = 'estimate_draft';
    }

    if (!smeta) {
      return 'Сессия ' + uid + ' (' + firstOf(sess.stage, '—') + '): смета не собрана — '
        + 'в сессии нет ни плана просчёта (бригада/сроки), ни черновика расчёта. '
        + 'Сначала выполните план просчёта в карточке, потом повторите.';
    }

    const t = (smeta && smeta.totals) || {};
    const cost = Number(t.cost) || Number(smeta.cost_total) || null;
    const kpNoVat = Number(t.price_no_vat) || Number(smeta.total_without_vat) || null;
    const kpWithVat = Number(t.price_with_vat) || Number(smeta.total_with_vat)
      || (kpNoVat ? kpNoVat * (1 + (Number(t.vat_pct) || 22) / 100) : null);
    const markup = Number(t.markup) || Number(smeta.markup_multiplier) || null;
    const margin = (cost && kpNoVat) ? ((kpNoVat - cost) / kpNoVat * 100) : null;

    if (!cost && !kpNoVat) {
      return 'Сессия ' + uid + ': смета есть, но итогов в ней нет (ни себестоимости, '
        + 'ни цены). Пересчитайте план просчёта — цифры не выдумываю.';
    }

    // ── СОХРАНЯЕМ смету (дефект 24.11.2026, этап 9) ───────────────────────
    // Раньше `run_calc` считал смету и отдавал цифры в ответе, но НИКУДА их
    // не писал. Последствие: `get_smeta` сразу после `run_calc` отвечал
    // «просчёт не выполнен», а `finalize_calc` — «смета не собрана».
    // То есть агент «собрал смету» и не смог её ни посмотреть, ни закрыть.
    //
    // Пишем в `estimate_draft` — туда же, куда пишет десктоп
    // (POST /sessions/:uid/calculate). Своё место хранения разошлось бы с
    // карточкой: РП открыл бы её и не увидел сметы из чата.
    let savedVersion = null;
    if (smeta) {
      try {
        // ── НЕ затираем настройки (дефект 24.11.2026, этап 9) ────────────
        // Раньше здесь `estimate_draft` перезаписывался урезанной обёрткой
        // {rows, totals, sections}. Два последствия:
        //   1. `params` (маржа, накладные, налог от `edit_finance`) терялись —
        //      правка финансов исчезала после любого пересчёта;
        //   2. `get_smeta` после `run_calc` отвечал БЕЗ строк цены: полные
        //      totals и subtotal/vat_sum не попадали в черновик.
        // Теперь кладём ПОЛНУЮ смету движка (у неё есть rows, params, totals,
        // subtotal, vat_sum) и поверх — служебные отметки. Настройки берём из
        // свежего расчёта, а чего в нём нет — из прежнего черновика.
        const prev = (sess.estimate_draft && typeof sess.estimate_draft === 'object')
          ? sess.estimate_draft : {};

        const fullSmeta = Object.assign({}, prev, smeta, {
          // Служебные поля — в конец, чтобы не перетереть данные расчёта
          saved_at: new Date().toISOString(),
          saved_by: 'mimir'
        });

        // `totals` — объединяем, а не замещаем: свежие значения главнее,
        // но остальные поля (margin_pct, fot, personnel…) обязаны выжить.
        fullSmeta.totals = Object.assign({}, prev.totals || {}, smeta.totals || {}, {
          cost: Number(t.cost) || null,
          price_no_vat: Number(t.price_no_vat) || null,
          price_with_vat: Number(t.price_with_vat) || null,
          vat_pct: Number(t.vat_pct) || 22,
          vat_sum: Number(t.vat_sum) || null,
          markup: Number(t.markup) || null,
          margin_pct: margin
        });

        // `params` — то, откуда движок берёт наценку/накладные/налог.
        // Без них `edit_finance` и `get_smeta` расходились с расчётом.
        fullSmeta.params = Object.assign({}, prev.params || {}, smeta.params || {});
        fullSmeta.rows = Array.isArray(smeta.rows) ? smeta.rows : (prev.rows || []);

        // ── Замок на деньгах: CAS по данным (NEW-11, 05.12.2026) ─────────
        // Сверка версии здесь не годится: `sess` прочитан раньше, чем
        // считалась смета, и между этими моментами конкурент успевает
        // записать. Условие «в базе всё ещё черновик, от которого я
        // считал» держит именно то, что важно: данные не подменили.
        const prevDraft = sess.estimate_draft == null ? null : sess.estimate_draft;
        const sv = await db.query(
          `UPDATE tkp_quick_sessions
              SET estimate_draft = $2::jsonb,
                  stage_version = stage_version + 1,
                  updated_at = NOW()
            WHERE session_uid = $1
              AND estimate_draft IS NOT DISTINCT FROM $3::jsonb
            RETURNING stage_version`,
          [uid, JSON.stringify(fullSmeta), JSON.stringify(prevDraft)]);
        if (!sv.rows.length) {
          return JSON.stringify({
            ok: false,
            session_uid: uid,
            smeta: { cost, kp_no_vat: kpNoVat },
            error: 'смета посчитана, но НЕ сохранена: смету одновременно правили '
              + 'или пересчитывали — версия данных ушла вперёд. '
              + 'Обнови карточку и повтори run_calc'
          });
        }
        savedVersion = Number(sv.rows[0] && sv.rows[0].stage_version) || null;
      } catch (e) {
        // Не сохранилось — говорим прямо, а не делаем вид, что всё хорошо:
        // иначе finalize_calc откажет «смета не собрана» без объяснения.
        return JSON.stringify({
          ok: false,
          session_uid: uid,
          smeta: { cost, kp_no_vat: kpNoVat },
          error: 'смета посчитана, но НЕ сохранена: '
            + String(e.message || '').slice(0, 120)
            + '. Повторите run_calc или соберите смету в карточке'
        });
      }
    } else if (source === 'estimate_draft') {
      // Взяли готовый черновик — сохранять нечего, но версию не трогаем.
      savedVersion = null;
    }

    return JSON.stringify({
      ok: true,
      session_uid: uid,
      source,
      saved: !!savedVersion,
      version: savedVersion,
      smeta: {
        cost: cost != null ? Math.round(cost * 100) / 100 : null,
        kp_no_vat: kpNoVat != null ? Math.round(kpNoVat * 100) / 100 : null,
        kp_with_vat: kpWithVat != null ? Math.round(kpWithVat * 100) / 100 : null,
        margin: margin != null ? Math.round(margin * 10) / 10 : null,
        markup: markup != null ? Math.round(markup * 1000) / 1000 : null,
        work_days: Number(t.work_days) || Number(calc.work_days) || null,
        man_hours: Number(t.man_hours) || Number(calc.man_hours) || null
      },
      message: source === 'calc_plan'
        ? 'Смета собрана по плану просчёта'
        : 'План просчёта не найден — показаны итоги сохранённого расчёта'
    });
  },

  /**
   * Правка финансов просчёта: маржа/наценка/НДС/накладные/скидка.
   *
   * ── Почему тот же движок, а не «подкрутить итог» ─────────────────────────
   * Деньги в проекте считает `asgard-smeta.recalcAsgardSmeta`. Своя правка
   * итоговой суммы разошлась бы со сметой в карточке: РП изменил маржу в
   * чате, открыл карточку — и увидел другие цифры. Поэтому патч кладётся в
   * `params` черновика, а итоги пересчитывает движок.
   *
   * ── Скидка ──────────────────────────────────────────────────────────────
   * Отдельного поля `discount` в движке НЕТ. Скидка выражается через
   * наценку: цена без НДС = материалы×matMarkup + оборудование + работы×markup,
   * значит нужная наценка на работы решается однозначно. После пересчёта
   * сверяем достигнутую цену с целевой — расхождение больше рубля считаем
   * ошибкой, а не «примерно так».
   *
   * @param {object} db
   * @param {object} user
   * @param {{session_uid:string, patch:object}} args
   */
  async edit_finance(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    const patch = (a.patch && typeof a.patch === 'object' && !Array.isArray(a.patch))
      ? a.patch
      : null;
    if (!patch || !Object.keys(patch).length) {
      return 'не удалось: patch пустой — нечего менять';
    }

    // Права: session_uid приходит от модели, а не от РП.
    const acc = await assertSessionWrite(db, user, uid);
    if (!acc.ok) {
      return acc.code === 404 ? 'не найдено: ' + acc.error : 'не удалось: нет доступа — ' + acc.error;
    }

    // ── Деньги — только в просчёте (канон 04.12.2026) ─────────────────────
    const gate = await assertCalcStage(db, uid);
    if (!gate.ok) return gate.message;

    // Белый список ключей. Неизвестный ключ — ошибка, а не молчание:
    // «изменил маржу», которой не было в патче, — это ложь РП.
    const ALLOW = ['margin_pct', 'markup', 'material_markup', 'overhead_pct', 'tax_rate', 'discount'];
    // ── Русские синонимы (дефект 18.11.2026) ─────────────────────────────
    // Модель регулярно присылает патч с русскими ключами («маржа», «скидка»).
    // Раньше это был честный отказ, но РП получал его вместо результата —
    // хотя смысл поля однозначен. Переводим, а не отказываем.
    const FIN_ALIASES = {
      маржа: 'margin_pct', маржа_процент: 'margin_pct', маржинальность: 'margin_pct',
      наценка: 'markup',
      наценка_на_материалы: 'material_markup', материальная_наценка: 'material_markup',
      накладные: 'overhead_pct', накладные_расходы: 'overhead_pct',
      налог: 'tax_rate', ставка_налога: 'tax_rate',
      скидка: 'discount'
    };
    const normPatch = {};
    const badKeys = [];
    for (const k of Object.keys(patch)) {
      const key = String(k).trim();
      const low = key.toLowerCase().replace(/\s+/g, '_');
      if (ALLOW.includes(key)) normPatch[key] = patch[k];
      else if (FIN_ALIASES[low]) normPatch[FIN_ALIASES[low]] = patch[k];
      else badKeys.push(key);
    }
    const unknown = badKeys;
    if (unknown.length) {
      return 'не удалось: неизвестные поля патча — ' + unknown.join(', ')
        + '. Допустимо: маржа, наценка, наценка на материалы, накладные, налог, скидка.';
    }
    const numOf = (k) => {
      if (normPatch[k] === undefined || normPatch[k] === null || normPatch[k] === '') return null;
      const v = Number(normPatch[k]);
      return Number.isFinite(v) ? v : NaN;
    };
    for (const k of ALLOW) {
      const v = numOf(k);
      if (Number.isNaN(v)) return 'не удалось: поле ' + k + ' не число';
    }

    // ── Конфликты патча ─────────────────────────────────────────────────
    // margin_pct, markup и discount задают ОДНО и то же — цену через наценку.
    // Если принять несколько, ответ «применил margin_pct=30» был бы неправдой:
    // победит последний в коде. Поэтому — честный отказ.
    const given = ALLOW.filter((k) => numOf(k) != null);
    const priceControls = given.filter((k) => k === 'margin_pct' || k === 'markup' || k === 'discount');
    if (priceControls.length > 1) {
      return 'не удалось: ' + priceControls.join(' и ') + ' задают одно и то же (цену). '
        + 'Оставьте одно поле: margin_pct, markup или discount';
    }

    const found = await sessionForArgs(db, { session_uid: uid }, user);
    if (!found.ok) return found.notFound ? 'не найдено: ' + found.error : 'не удалось: ' + found.error;
    const sess = found.sess;

    const built = await buildSmetaForSession(db, sess);
    if (!built.ok) return 'не удалось: ' + built.error;

    // Клон в движковой форме: правка не должна портить объект сессии до
    // успешного пересчёта, а легаси-черновик обязан стать asgard_v1 — иначе
    // движок не найдёт rows/params и посчитает смету на дефолтах.
    const draft = asgardV1FromDraft(built.smeta);
    draft.params = draft.params && typeof draft.params === 'object' ? draft.params : {};
    const before = smetaMoney(draft);

    const applied = [];
    // Структурные поля применяем ДО подбора наценки: накладные и налог
    // меняют цену, и подбор обязан считаться от итоговой структуры.
    const matMarkup = numOf('material_markup');
    if (matMarkup != null) {
      if (!(matMarkup >= 1)) return 'не удалось: material_markup не может быть меньше 1';
      draft.params.material_markup = matMarkup;
      applied.push('material_markup=' + matMarkup);
    }
    const overhead = numOf('overhead_pct');
    if (overhead != null) {
      if (overhead < 0 || overhead > 100) return 'не удалось: overhead_pct — проценты 0…100';
      draft.params.overhead = overhead / 100;
      applied.push('overhead_pct=' + overhead);
    }
    const tax = numOf('tax_rate');
    if (tax != null) {
      if (tax < 0 || tax > 100) return 'не удалось: tax_rate — проценты 0…100';
      draft.params.income_tax = tax / 100;
      applied.push('tax_rate=' + tax);
    }

    const asgardSmeta = require('./asgard-smeta');

    // Наценку прямо указали коэффициентом — это и есть наценка, без подбора.
    const markup = numOf('markup');
    if (markup != null) {
      if (!(markup > 1)) return 'не удалось: markup — коэффициент больше 1 (например 1.4)';
      draft.params.markup = markup;
      // `markup_chosen` обязателен: без него движок считает 1.5 «наследием
      // старого фронта» и меняет наценку на ступенчатую (см. asgard-smeta).
      draft.params.markup_chosen = 1;
      applied.push('markup=' + markup);
    }

    // Маржа и скидка — это ЦЕЛЕВАЯ ЦЕНА, а не коэффициент. Считаем наценку
    // точно, иначе РП прочитает «маржа 30 %», а в смете будет 22 %.
    const marginPct = numOf('margin_pct');
    const discount = numOf('discount');
    if (marginPct != null || discount != null) {
      if (marginPct != null && !(marginPct > 0 && marginPct < 100)) {
        return 'не удалось: margin_pct — проценты больше 0 и меньше 100';
      }
      if (discount != null && !(discount > 0 && discount < 100)) {
        return 'не удалось: discount — проценты больше 0 и меньше 100';
      }
      // База для цели: пересчёт с уже применёнными структурными полями.
      const baseForTarget = asgardSmeta.recalcAsgardSmeta(draft);
      const baseNoVat = Number(baseForTarget.totals && baseForTarget.totals.price_no_vat) || 0;
      if (!(baseNoVat > 0)) {
        return 'не удалось: цена без НДС в смете не посчитана — '
          + 'процент считать не от чего; сначала выполните план просчёта';
      }
      const target = marginPct != null
        ? round2(baseForTarget.totals.cost / (1 - marginPct / 100))
        : round2(baseNoVat * (1 - discount / 100));
      const solved = solveMarkupForPrice(baseForTarget, target);
      if (!solved.ok) {
        return 'не удалось: ' + solved.error
          + '. Уменьшите ' + (marginPct != null ? 'маржу' : 'скидку')
          + ' или правьте наценку на материалы';
      }
      draft.params.markup = solved.markup;
      draft.params.markup_chosen = 1;
      applied.push((marginPct != null ? 'margin_pct=' : 'discount=') + (marginPct != null ? marginPct : discount));
    }

    let after;
    try {
      after = asgardSmeta.recalcAsgardSmeta(draft);
    } catch (e) {
      return 'не удалось: пересчёт не выполнен — ' + (e && e.message ? e.message : 'ошибка движка');
    }
    const afterMoney = smetaMoney(after);

    // ── Сверка цели ──────────────────────────────────────────────────────
    // Если достигнутая маржа/цена расходится с заявленной больше чем на
    // рубль (или на 0.1 п.п. маржи), правка НЕ применилась — говорим прямо
    // и не сохраняем. Иначе в карточке и в ответе будут разные числа.
    if (marginPct != null) {
      const got = afterMoney.margin;
      if (got == null || Math.abs(got - marginPct) > 0.15) {
        return 'не удалось: маржу ' + marginPct + '% не удалось выдержать — получилось '
          + (got == null ? '—' : got + '%') + '. Уменьшите маржу или правьте наценку на материалы';
      }
    }
    if (discount != null) {
      const target = round2(Number(before.kp_no_vat) * (1 - discount / 100));
      if (Math.abs(afterMoney.kp_no_vat - target) > 1) {
        return 'не удалось: скидку ' + discount + '% не удалось выдержать — цена '
          + money(afterMoney.kp_no_vat) + ' вместо ' + money(target)
          + '. Уменьшите скидку или правьте состав работ';
      }
    }

    // ── Сохранение с повышением версии этапа ─────────────────────────────
    // expected_version не передаём: правка идёт от только что прочитанного
    // состояния. Вторая вкладка получит свою версию и перечитает состояние.
    //
    // ── Почему не «просто after» ─────────────────────────────────────────
    // `estimate_draft` несёт не только деньги: в `ai_meta.analysis` лежат
    // резюме, риски и рекомендации, из которых собирается отчёт директору, а
    // в `meta` — тема и сроки. Полная замена объекта стёрла бы их, и после
    // правки маржи отчёт вышел бы без анализа. Поэтому пересчитанные поля
    // кладём поверх исходного черновика, а `ai_meta` синхронизируем — иначе
    // легаси-генераторы продолжат читать старую наценку (это уже был дефект
    // 21.06.2026 в direct-edit).
    const savedDraft = Object.assign({}, sess.estimate_draft || {}, after);
    if (savedDraft.ai_meta && typeof savedDraft.ai_meta === 'object') {
      const aiMeta = Object.assign({}, savedDraft.ai_meta);
      aiMeta.totals = Object.assign({}, aiMeta.totals || {}, after.totals || {});
      aiMeta.estimate = Object.assign({}, aiMeta.estimate || {}, {
        markup_multiplier: after.totals ? after.totals.markup : after.params.markup,
        material_markup: after.params.material_markup
      });
      // Сводка и второй раздел отчёта описывают старые деньги — их нельзя
      // оставлять: текст противоречил бы новым цифрам (тот же сброс, что в
      // POST /direct-edit).
      if (aiMeta.analysis && typeof aiMeta.analysis === 'object') {
        aiMeta.analysis = Object.assign({}, aiMeta.analysis, {
          summary: null,
          section_2_text: null
        });
      }
      savedDraft.ai_meta = aiMeta;
    }

    const have = await tableColumns(db, 'tkp_quick_sessions');
    const setParts = ['estimate_draft = $1::jsonb', 'updated_at = NOW()'];
    if (have.has('stage_version')) setParts.push('stage_version = COALESCE(stage_version, 0) + 1');
    // ── Замок на деньгах: CAS по САМИМ данным, а не по версии (NEW-11) ───
    // Версия не годится: `edit_finance` читает смету раньше, чем версию,
    // и между этими чтениями конкурент успевает записать. Сверка «версия
    // сейчас = версия, которую я прочитал» пропускает такой вызов, потому
    // что версию он читает уже ПОСЛЕ конкурента — а черновик у него в
    // руках старый. 3 потери из 10 параллельных вызовов.
    //
    // Правильное условие — «в базе всё ещё ЗНАЧЕНИЕ, от которого я считал».
    // `IS NOT DISTINCT FROM` сравнивает и NULL (пустой черновик), и jsonb.
    // Тогда запись проходит только если данные не менялись, и второй
    // вызов честно получает отказ вместо молчаливой потери.
    const prevDraft = sess.estimate_draft == null ? null : sess.estimate_draft;
    let saved = null;
    try {
      const params = [JSON.stringify(savedDraft), uid, JSON.stringify(prevDraft)];
      let sql = `UPDATE tkp_quick_sessions SET ${setParts.join(', ')}
          WHERE session_uid = $2
            AND estimate_draft IS NOT DISTINCT FROM $3::jsonb`;
      sql += ` RETURNING ${have.has('stage_version')
        ? 'stage_version' : 'NULL::integer AS stage_version'}`;
      const r = await db.query(sql, params);
      if (!r.rows.length) {
        return 'нельзя: смету одновременно правил кто-то ещё (или её пересчитали) — '
          + 'правка денег не применена, чтобы не потерять чужой расчёт. '
          + 'Обнови карточку и повтори';
      }
      saved = r.rows[0] || null;
    } catch (e) {
      return 'не удалось: правка не сохранена — ' + (e && e.message ? e.message : 'ошибка БД');
    }

    return JSON.stringify({
      ok: true,
      session_uid: uid,
      applied,
      version: saved ? Number(saved.stage_version) || null : null,
      before,
      after: afterMoney,
      markup: after && after.params ? Math.round((Number(after.params.markup) || 0) * 1000) / 1000 : null,
      message: 'Финансы обновлены'
    });
  },

  /**
   * Excel с живыми формулами: смета, ведомость работ или МТР.
   *
   * ── Формулы, а не значения ───────────────────────────────────────────────
   * Требование заказчика — «таблица Excel с формулами, чтобы можно было
   * править». Поэтому:
   *   • смета идёт через `asgard-smeta-xlsx` — там уже `=C*E*IF(...)`, `SUM`,
   *     наценки и НДС ссылками на ячейки параметров;
   *   • ДВ и МТР собираются здесь, но суммы тоже формулами (`C*E`, `SUM`),
   *     а не заранее посчитанными числами.
   * Наличие формул ПРОВЕРЯЕТСЯ после генерации: файл перечитывается и
   * считается число ячеек с формулой. Ноль — честная ошибка, а не «готово».
   *
   * @param {object} db
   * @param {object} user
   * @param {{session_uid?:string, tender_id?:number, work_id?:number,
   *          kind?:'smeta'|'dv'|'mtr'}} args
   */
  async make_excel(db, user, args) {
    const a = args || {};
    const kindRaw = String(a.kind || 'smeta').toLowerCase();
    const kind = ['smeta', 'dv', 'mtr'].includes(kindRaw) ? kindRaw : null;
    if (!kind) return makeExcelFail('kind — smeta, dv или mtr');

    const found = await sessionForArgs(db, a, user);
    if (!found.ok) return found.notFound ? ('не найдено: ' + found.error) : makeExcelFail(found.error);
    const sess = found.sess;

    const acc = await assertSessionWrite(db, user, sess.session_uid);
    if (!acc.ok) {
      return acc.code === 404 ? ('не найдено: ' + acc.error) : makeExcelFail('нет доступа — ' + acc.error);
    }

    const card = await cardForSession(db, sess);
    if (!card.ok) return makeExcelFail(card.error);

    // ── Смета — только в просчёте (F-6, 05.12.2026) ─────────────────────
    // `make_excel(kind='smeta')` собирает ту же смету, что `run_calc`, и
    // кладёт файл в карточку. Гейта здесь не было: на открытом анализе
    // `run_calc` отказывал, а xlsx со деньгами собирался и уходил РП.
    // Значит запрет держался на дисциплине модели, а не на коде.
    if (kind === 'smeta') {
      const gateExcel = await assertCalcStage(db, sess.session_uid);
      if (!gateExcel.ok) return makeExcelFail(gateExcel.message);
    }

    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    let buffer = null;
    let filename = '';
    let sheet = '';
    let dataRows = 0;

    if (kind === 'smeta') {
      const built = await buildSmetaForSession(db, sess);
      if (!built.ok) return makeExcelFail(built.error);
      // Черновик бывает легаси-формы (деньги в `ai_meta.totals`) — приводим
      // к asgard_v1, иначе сборщик xlsx посчитает смету на дефолтах.
      let forXlsx;
      try {
        forXlsx = asgardV1FromDraft(built.smeta);
      } catch (e) {
        return makeExcelFail('смета не нормализована — ' + (e && e.message ? e.message : 'ошибка движка'));
      }
      // Смета приходит без метаданных карточки — движку они нужны для шапки
      // файла (заказчик, объект, срок). Дополняем копию, оригинал не трогаем.
      forXlsx.meta = Object.assign({}, forXlsx.meta || {}, {
        title: card.project.subject || forXlsx.meta && forXlsx.meta.title,
        customer: card.customer.name,
        object: card.project.object || (forXlsx.meta && forXlsx.meta.object) || ''
      });
      try {
        const asgardXlsx = require('./asgard-smeta-xlsx');
        buffer = await asgardXlsx.buildAsgardSmetaXlsx(forXlsx);
      } catch (e) {
        return makeExcelFail('Excel не собран — ' + (e && e.message ? e.message : 'ошибка генератора'));
      }
      filename = 'smeta_' + stamp + '.xlsx';
      sheet = 'Смета';
      dataRows = Array.isArray(forXlsx.rows) ? forXlsx.rows.length : 0;
    } else {
      // ДВ и МТР: ExcelJS с формулами по строке и SUM в итоге.
      const ExcelJS = require('exceljs');
      const wb = new ExcelJS.Workbook();
      wb.creator = 'ASGARD CRM — Мимир';
      wb.created = new Date();
      const st = (sess.stage_state && typeof sess.stage_state === 'object') ? sess.stage_state : {};
      const calc = (st.calc && typeof st.calc === 'object') ? st.calc : {};

      if (kind === 'dv') {
        const positions = Array.isArray(st.positions) ? st.positions : [];
        if (!positions.length) {
          return makeExcelFail('в сессии нет ведомости работ (ДВ) — сначала запустите анализ');
        }
        sheet = 'Ведомость работ';
        const ws = wb.addWorksheet(sheet, { views: [{ showGridLines: false }] });
        ws.columns = [
          { width: 6 }, { width: 58 }, { width: 12 }, { width: 10 },
          { width: 12 }, { width: 12 }, { width: 14 }, { width: 18 }
        ];
        const shifts = Number(calc.shifts_per_day) || Number(calc.shift_mode) || 1;
        const shiftHours = Number(calc.shift_hours) || 12;

        ws.mergeCells('A1:H1');
        ws.getCell('A1').value = 'ВЕДОМОСТЬ РАБОТ (ДВ) — ' + (card.project.subject || 'просчёт');
        ws.getCell('A1').font = { bold: true, size: 13 };

        // Параметры — отдельными ячейками, чтобы формула трудоёмкости
        // ссылалась на них, а не на «магические» числа.
        ws.getCell('A3').value = 'Смен в сутки';
        ws.getCell('B3').value = shifts;
        ws.getCell('A4').value = 'Часов в смене';
        ws.getCell('B4').value = shiftHours;
        ['B3', 'B4'].forEach((ref) => {
          ws.getCell(ref).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCE6F1' } };
        });

        const head = ['№', 'Работа', 'Объём', 'Ед.', 'Люди', 'Суток', 'Трудоёмкость, чел·ч', 'По составу, чел·ч'];
        const headRow = 6;
        head.forEach((h, i) => {
          const c = ws.getCell(headRow, i + 1);
          c.value = h;
          c.font = { bold: true };
          c.alignment = { wrapText: true, vertical: 'middle' };
        });

        positions.forEach((p, i) => {
          const r = headRow + 1 + i;
          ws.getCell(`A${r}`).value = i + 1;
          ws.getCell(`B${r}`).value = String(p.name || '');
          ws.getCell(`C${r}`).value = Number(p.volume) || 0;
          ws.getCell(`D${r}`).value = String(p.unit || '');
          ws.getCell(`E${r}`).value = Number(p.people) || 0;
          ws.getCell(`F${r}`).value = Number(p.days) || 0;
          ws.getCell(`G${r}`).value = Number(p.mh) || 0;
          // «По составу» — проверка трудоёмкости: люди × суток × смены × часы.
          // Формула, а не число: РП поправит людей — строка пересчитается.
          ws.getCell(`H${r}`).value = { formula: `E${r}*F${r}*$B$3*$B$4` };
        });

        const firstData = headRow + 1;
        const lastData = headRow + positions.length;
        const totalRow = lastData + 1;
        ws.getCell(`B${totalRow}`).value = 'ИТОГО';
        ws.getCell(`B${totalRow}`).font = { bold: true };
        ws.getCell(`G${totalRow}`).value = { formula: `SUM(G${firstData}:G${lastData})` };
        ws.getCell(`H${totalRow}`).value = { formula: `SUM(H${firstData}:H${lastData})` };
        ws.getCell(`G${totalRow}`).font = { bold: true };
        ws.getCell(`H${totalRow}`).font = { bold: true };
        dataRows = positions.length;
        filename = 'dv_' + stamp + '.xlsx';
      } else {
        // ── МТР: единый резолвер по всем местам хранения (resolveSessionMtr).
        // До 24.11.2026 знали только calc.mtr → stage_state.mtr, и
        // `make_excel('mtr')` отказывал на сессии, где МТР лежали в
        // `asgard_smeta.mtr` (тендер 2194: 5 позиций «есть», агент «не вижу»).
        const mtr = resolveSessionMtr(st, calc, sess.estimate_draft).mtr;
        if (!mtr.length) {
          return makeExcelFail('в сессии нет перечня МТР — сначала запустите анализ и план просчёта');
        }
        sheet = 'МТР';
        const ws = wb.addWorksheet(sheet, { views: [{ showGridLines: false }] });
        ws.columns = [
          { width: 6 }, { width: 52 }, { width: 10 }, { width: 8 },
          { width: 14 }, { width: 16 }, { width: 16 }
        ];
        ws.mergeCells('A1:G1');
        ws.getCell('A1').value = 'МАТЕРИАЛЫ И ТЕХНИКА (МТР) — ' + (card.project.subject || 'просчёт');
        ws.getCell('A1').font = { bold: true, size: 13 };

        const head = ['№', 'Наименование', 'Кол-во', 'Ед.', 'Цена, ₽', 'Источник', 'Сумма, ₽'];
        const headRow = 3;
        head.forEach((h, i) => {
          const c = ws.getCell(headRow, i + 1);
          c.value = h;
          c.font = { bold: true };
          c.alignment = { wrapText: true };
        });

        const SOURCE_RU = { warehouse: 'склад', purchase: 'закупка', rent: 'аренда' };
        mtr.forEach((m, i) => {
          const r = headRow + 1 + i;
          ws.getCell(`A${r}`).value = i + 1;
          ws.getCell(`B${r}`).value = String(m.name || '');
          ws.getCell(`C${r}`).value = Number(m.qty) || 0;
          ws.getCell(`D${r}`).value = String(m.unit || '');
          ws.getCell(`E${r}`).value = Number(m.price) || 0;
          ws.getCell(`E${r}`).numFmt = '#,##0.00';
          ws.getCell(`F${r}`).value = SOURCE_RU[String(m.source || '')] || String(m.source || '—');
          // Сумма строки — формула: РП поправит количество или цену.
          ws.getCell(`G${r}`).value = { formula: `C${r}*E${r}` };
          ws.getCell(`G${r}`).numFmt = '#,##0.00';
        });

        const firstData = headRow + 1;
        const lastData = headRow + mtr.length;
        const totalRow = lastData + 1;
        ws.getCell(`B${totalRow}`).value = 'ИТОГО';
        ws.getCell(`B${totalRow}`).font = { bold: true };
        ws.getCell(`G${totalRow}`).value = { formula: `SUM(G${firstData}:G${lastData})` };
        ws.getCell(`G${totalRow}`).numFmt = '#,##0.00';
        ws.getCell(`G${totalRow}`).font = { bold: true };
        dataRows = mtr.length;
        filename = 'mtr_' + stamp + '.xlsx';
      }

      try {
        buffer = Buffer.from(await wb.xlsx.writeBuffer());
      } catch (e) {
        return makeExcelFail('Excel не собран — ' + (e && e.message ? e.message : 'ошибка записи книги'));
      }
    }

    if (!buffer || !buffer.length) return makeExcelFail('Excel пуст — генератор вернул 0 байт');

    // ── Проверка формул по готовому файлу ────────────────────────────────
    // «Формулы есть» — это утверждение, его надо доказать перечитыванием
    // книги, а не обещанием генератора.
    let formulaCells = 0;
    try {
      const ExcelJS = require('exceljs');
      const check = new ExcelJS.Workbook();
      await check.xlsx.load(buffer);
      check.eachSheet((ws) => {
        ws.eachRow((row) => {
          row.eachCell((cell) => {
            if (cell && cell.formula) formulaCells += 1;
          });
        });
      });
    } catch (_) {
      formulaCells = 0;
    }
    if (!formulaCells) {
      return makeExcelFail('в книге нет ни одной формулы — файл с одними значениями '
        + 'заказчику не годится (требование «править в Excel»)');
    }

    const savedDoc = await saveArtifact(db, card, {
      filename,
      buffer,
      mime: XLSX_MIME,
      kind: kind === 'smeta' ? 'mimir_smeta' : 'mimir_excel_' + kind
    });
    if (!savedDoc.ok) return makeExcelFail(savedDoc.error);

    return JSON.stringify({
      ok: true,
      file: filename,
      download_name: filename,
      url: savedDoc.url,
      preview_url: savedDoc.preview_url,
      mime: XLSX_MIME,
      size: buffer.length,
      rows: dataRows,
      sheet,
      formula_cells: formulaCells,
      formulas: true,
      message: 'Excel создан'
    });
  },

  /**
   * Отчёт на бланке: отчёт директору, чек-лист анализа или отчёт по смете.
   *
   * ── Только существующие шаблоны ─────────────────────────────────────────
   * В `templates/` есть `director-report-tpl.docx` (бланк ООО «Асгард-Сервис»)
   * и `analysis-checklist.docx`. Отдельного шаблона «отчёт по смете» нет,
   * поэтому kind=smeta_report собирается тем же бланком директора, но с
   * явной пометкой в ответе — выдумывать вёрстку нельзя.
   *
   * PDF делается из DOCX через libreoffice (`letter/_shared.convertDocxToPdf`),
   * как письма и ОБС. Нет конвертера — честный отказ: HTML→PDF дал бы файл,
   * который не совпадает с Word.
   *
   * @param {object} db
   * @param {object} user
   * @param {{session_uid?:string, tender_id?:number, work_id?:number,
   *          kind?:'work_report'|'analysis'|'smeta_report',
   *          format?:'docx'|'pdf'}} args
   */
  async make_report(db, user, args) {
    const a = args || {};
    const kindRaw = String(a.kind || 'work_report').toLowerCase();
    const kind = ['work_report', 'analysis', 'smeta_report'].includes(kindRaw) ? kindRaw : null;
    if (!kind) return 'не удалось: kind — work_report, analysis или smeta_report';
    const format = String(a.format || 'docx').toLowerCase() === 'pdf' ? 'pdf' : 'docx';

    // ── Чек-лист анализа строится по тендеру, сессия ему не нужна ────────
    if (kind === 'analysis') {
      const tenderId = Number(a.tender_id) || 0;
      if (!tenderId) return 'не удалось: для чек-листа анализа нужен tender_id';
      const cl = (await db.query(
        'SELECT * FROM tender_analysis_checklists WHERE tender_id = $1',
        [tenderId]
      ).catch(() => ({ rows: [] }))).rows[0];
      if (!cl) {
        return 'не найдено: чек-лист по тендеру #' + tenderId + ' не заполнен — '
          + 'заполните его в карточке анализа, потом повторите';
      }
      const t = (await db.query(
        'SELECT id, customer_name, customer_inn, tender_title FROM tenders WHERE id = $1 AND deleted_at IS NULL',
        [tenderId]
      ).catch(() => ({ rows: [] }))).rows[0];
      if (!t) return 'не найдено: тендер #' + tenderId + ' отсутствует';

      let authorName = '—';
      try {
        const au = await db.query('SELECT name FROM users WHERE id = $1', [cl.created_by_user_id]);
        authorName = firstOf(au.rows[0] && au.rows[0].name, '—');
      } catch (_) { /* подпись необязательна */ }

      let docxBuf;
      try {
        const docx = require('./analysis-checklist-docx');
        docxBuf = docx.buildChecklistDocx({
          template: cl.template_snapshot,
          answers: cl.answers,
          free_answers: cl.free_answers,
          tender: t,
          authorName,
          createdAt: cl.updated_at || cl.created_at
        });
        // Плейсхолдеры в готовом файле — дефект шаблона, а не «мелочь»:
        // заказчик увидит «{customer_name}» вместо реквизитов.
        const bad = docx.assertNoPlaceholders(docxBuf);
        if (bad.length) {
          return 'не удалось: шаблон чек-листа отрендерился с плейсхолдерами ('
            + bad.join(', ') + ') — правьте шаблон, а не документ';
        }
      } catch (e) {
        return 'не удалось: чек-лист не собран — ' + (e && e.message ? e.message : 'ошибка шаблона');
      }

      const card = {
        ok: true, entityKind: 'tender', entityId: tenderId,
        project: { subject: firstOf(t.tender_title) || 'Тендер #' + tenderId },
        customer: { name: firstOf(t.customer_name) || 'заказчик', inn: firstOf(t.customer_inn) || '', address: '' }
      };
      return finishReportArtifact(db, card, {
        docxBuf, format, baseName: 'analysis_checklist_' + tenderId,
        kind: 'mimir_analysis_checklist'
      });
    }

    // ── work_report / smeta_report собираются из просчёта ────────────────
    const found = await sessionForArgs(db, a, user);
    if (!found.ok) return found.notFound ? 'не найдено: ' + found.error : 'не удалось: ' + found.error;
    const sess = found.sess;

    const acc = await assertSessionWrite(db, user, sess.session_uid);
    if (!acc.ok) {
      return acc.code === 404 ? 'не найдено: ' + acc.error : 'не удалось: нет доступа — ' + acc.error;
    }

    const card = await cardForSession(db, sess);
    if (!card.ok) return 'не удалось: ' + card.error;

    // ── Отчёт по смете — только в просчёте (F-6, 05.12.2026) ────────────
    // Тот же обход, что и через `make_excel(kind='smeta')`: на открытом
    // анализе `run_calc` отказывал, а docx с деньгами собирался и ложился
    // в карточку. Отчёт директору по работе (`work_report`) — не деньги,
    // его не трогаем.
    if (kind === 'smeta_report') {
      const gateReport = await assertCalcStage(db, sess.session_uid);
      if (!gateReport.ok) return gateReport.message;
    }

    const built = await buildSmetaForSession(db, sess);
    if (!built.ok) return 'не удалось: ' + built.error;

    // Перекладка полей в форму генератора — без своих формул денег.
    // Смета приводится к asgard_v1: легаси-черновик иначе даст нули в отчёте.
    let normalized;
    try {
      normalized = asgardV1FromDraft(built.smeta);
    } catch (e) {
      return 'не удалось: смета не нормализована — ' + (e && e.message ? e.message : 'ошибка движка');
    }
    const rep = reportInputFromDraft(normalized);

    // Автор подписи — реальный пользователь, инициировавший действие:
    // хардкод чужой фамилии в отчёте уже был дефектом 19.06.2026.
    const authorName = firstOf(user && user.name) || null;

    let docxBuf;
    try {
      const docGen = require('./document-generator');
      docxBuf = await docGen.generateDirectorReportDocx(
        rep,
        {
          subject: card.project.subject,
          object: card.project.object,
          deadline: card.project.deadline,
          payment_terms: ''
        },
        card.customer,
        rep.analysis,
        { author: authorName ? { name: authorName } : undefined }
      );
    } catch (e) {
      return 'не удалось: отчёт не собран — ' + (e && e.message ? e.message : 'ошибка шаблона');
    }

    const baseName = (kind === 'smeta_report' ? 'smeta_report_' : 'work_report_')
      + (Number(sess.tender_id) || Number(sess.pre_tender_id) || found.sess.session_uid);
    const out = await finishReportArtifact(db, card, {
      docxBuf, format, baseName,
      kind: kind === 'smeta_report' ? 'mimir_smeta_report' : 'mimir_director_report'
    });

    // smeta_report: отдельного шаблона в templates/ нет — говорим прямо,
    // чтобы РП не искал в документе то, чего там не бывает.
    if (kind === 'smeta_report' && out && out[0] === '{') {
      try {
        const parsed = JSON.parse(out);
        if (parsed && parsed.ok) {
          parsed.template_note = 'Отдельного шаблона «отчёт по смете» в templates/ нет — '
            + 'собран по бланку отчёта директору (director-report-tpl.docx)';
          return JSON.stringify(parsed);
        }
      } catch (_) { /* не JSON — вернём как есть */ }
    }
    return out;
  },

  /**
   * Прикрепить уже загруженный файл к карточке.
   *
   * ── Где хранятся вложения ───────────────────────────────────────────────
   * Тендер: `documents` — по нему работает и `/api/files`, и OCR, и карточка.
   * Заявка: `pre_tender_requests.manual_documents` (JSONB) — ровно как
   * `POST /:id/upload-docs`, включая системную папку `pm_upload`.
   *
   * ── Почему файл не копируется ───────────────────────────────────────────
   * Файл уже лежит в `uploads/` (почта, ТКП, генератор). Копия создала бы
   * два независимых файла и «пропавший» документ после удаления одного.
   * Привязываем тот же путь; содержимое не меняется.
   *
   * @param {object} db
   * @param {object} user
   * @param {{tender_id?:number, pre_tender_id?:number, file_name:string,
   *          file_url?:string}} args
   */
  async attach_to_card(db, user, args) {
    const a = args || {};
    const ref = refOf(a);
    if (!ref.tender_id && !ref.pre_tender_id) {
      return fail('NO_ARG', 'не удалось: нужен tender_id или pre_tender_id — карточка, к которой крепим файл');
    }
    const name = String(a.file_name || '').trim().slice(0, 300);
    if (!name) return fail('NO_ARG', 'не удалось: нужен file_name — имя файла, которое видит РП');

    const hit = await locateUploadFile(db, ref, name, a.file_url);
    if (!hit.ok) return 'не удалось: ' + hit.error;

    const docName = String(name).slice(0, 300);
    const userId = Number(user && user.id) || null;

    // ── Тендер: запись в documents ───────────────────────────────────────
    if (ref.tender_id) {
      // Дубль проверяем по пути, а не по имени: у одного тендера бывает
      // «КП.pdf» от разных поставщиков, и второй молча не должен исчезнуть.
      const dup = await db.query(
        `SELECT id, original_name FROM documents
          WHERE tender_id = $1 AND (file_url = $2 OR download_url = $3)
          ORDER BY id DESC LIMIT 1`,
        [ref.tender_id, hit.rel, '/' + hit.rel]
      ).catch(() => ({ rows: [] }));
      if (dup.rows[0]) {
        return JSON.stringify({
          ok: true,
          document_id: dup.rows[0].id,
          name: firstOf(dup.rows[0].original_name, docName),
          already_attached: true,
          message: 'Файл уже привязан к карточке'
        });
      }

      // Колонки читаем по факту: `download_url`/`file_url` добавлялись
      // вручную на проде и в миграциях части контуров отсутствуют.
      const have = await tableColumns(db, 'documents');
      if (!have.size) return fail('DB_SCHEMA', 'не удалось: таблицы documents нет в этой базе');
      const cols = ['filename', 'original_name', 'mime_type', 'size', 'type', 'tender_id'];
      const vals = [
        path.basename(hit.abs).slice(0, 500),
        docName,
        hit.mime,
        Number(hit.size) || 0,
        'attached',
        ref.tender_id
      ];
      if (have.has('uploaded_by')) { cols.push('uploaded_by'); vals.push(userId); }
      if (have.has('file_url')) { cols.push('file_url'); vals.push(hit.rel); }
      if (have.has('download_url')) { cols.push('download_url'); vals.push('/' + hit.rel); }
      cols.push('created_at');

      const ph = vals.map((_, i) => '$' + (i + 1));
      let ins;
      try {
        ins = await db.query(
          `INSERT INTO documents (${cols.join(', ')}) VALUES (${ph.join(', ')}, NOW())
           RETURNING id, original_name`,
          vals
        );
      } catch (e) {
        return 'не удалось: файл не привязан — ' + (e && e.message ? e.message : 'ошибка БД');
      }
      const row = ins.rows[0];
      if (!row) return fail('FILE_IO', 'не удалось: запись о файле не создана (INSERT вернул пусто)');

      // Флаг карточки: по нему реестр показывает «есть документы».
      try {
        await db.query('UPDATE tenders SET has_documents = true, updated_at = NOW() WHERE id = $1', [ref.tender_id]);
      } catch (_) { /* колонки может не быть */ }

      return JSON.stringify({
        ok: true,
        document_id: row.id,
        name: firstOf(row.original_name, docName),
        url: '/' + hit.rel,
        message: 'Файл привязан к карточке'
      });
    }

    // ── Заявка: manual_documents ─────────────────────────────────────────
    const pt = (await db.query(
      'SELECT manual_documents, document_folders FROM pre_tender_requests WHERE id = $1',
      [ref.pre_tender_id]
    ).catch(() => ({ rows: [] }))).rows[0];
    if (!pt) return 'не найдено: заявки #' + ref.pre_tender_id + ' нет';

    const docs = Array.isArray(pt.manual_documents) ? pt.manual_documents.slice() : [];
    const already = docs.findIndex((m) => String((m && (m.path || m.file_path)) || '') === hit.rel);
    if (already >= 0) {
      return JSON.stringify({
        ok: true,
        document_id: null,
        document_index: already,
        name: firstOf(docs[already].original_name, docs[already].filename, docName),
        already_attached: true,
        message: 'Файл уже привязан к карточке'
      });
    }

    let entry;
    try {
      // Папку проставляет тот же модуль, что у загрузчика карточки —
      // иначе файл попадёт в «без папки» и РП его не найдёт в проводнике.
      const folders = require('./pre-tender-doc-folders');
      entry = folders.tagDocumentFolder({
        filename: path.basename(hit.abs).slice(0, 300),
        original_name: docName,
        mime_type: hit.mime,
        size: Number(hit.size) || 0,
        path: hit.rel,
        file_path: hit.rel,
        uploaded_at: new Date().toISOString(),
        source: 'attach',
        attached_by: userId
      }, pt.document_folders);
    } catch (_) {
      entry = {
        filename: path.basename(hit.abs).slice(0, 300),
        original_name: docName,
        mime_type: hit.mime,
        size: Number(hit.size) || 0,
        path: hit.rel,
        file_path: hit.rel,
        uploaded_at: new Date().toISOString(),
        source: 'attach'
      };
    }
    docs.push(entry);

    try {
      await db.query(
        'UPDATE pre_tender_requests SET manual_documents = $1::jsonb, has_documents = true, updated_at = NOW() WHERE id = $2',
        [JSON.stringify(docs), ref.pre_tender_id]
      );
    } catch (e) {
      return 'не удалось: файл не привязан — ' + (e && e.message ? e.message : 'ошибка БД');
    }

    // У заявки нет числового id документа — есть индекс в массиве. Отдаём
    // оба поля, чтобы модель не выдумывала «document_id».
    return JSON.stringify({
      ok: true,
      document_id: null,
      document_index: docs.length - 1,
      name: docName,
      url: '/' + hit.rel,
      message: 'Файл привязан к карточке'
    });
  },

  /**
   * Предпросмотр ТКП БЕЗ записи.
   *
   * Ничего не пишет: ни в tkp, ни на диск, ни номеров не тратит. Возвращает
   * готовое тело для `POST /api/tkp/preview-pdf` — тот рендерит PDF из
   * виртуального объекта и в БД не ходит (см. src/routes/tkp.js, 1071-1137).
   * Поэтому здесь достаточно собрать то же тело, что шлёт модалка ТКП.
   *
   * @param {object} db
   * @param {object} user
   * @param {{tender_id:number, mode?:'full'|'short'}} args
   */
  async preview_tkp(db, user, args) {
    // Заявка или тендер — оба допустимы (этап 0д, 23.11.2026).
    const preId = Number(args && args.pre_tender_id) || 0;
    const plan = preId
      ? await buildTkpPlanFromRequest(db, preId, args && args.mode)
      : await buildTkpPlan(db, args && args.tender_id, args && args.mode);
    if (!plan.ok) return 'не удалось: ' + plan.error;

    const body = {
      subject: plan.subject,
      tender_id: plan.tenderId,
      pre_tender_id: plan.preTenderId || null,
      customer_name: plan.tender.customer_name || null,
      customer_inn: plan.tender.customer_inn || null,
      customer_address: plan.tender.customer_address || null,
      contact_person: plan.tender.contact_person || null,
      contact_phone: plan.tender.contact_phone || null,
      contact_email: plan.tender.contact_email || null,
      work_description: plan.description,
      items: plan.items,
      total_sum: plan.subtotal,
      deadline: plan.deadlineText,
      validity_days: 30,
      payment_terms: plan.paymentTerms,
      kp_variant: plan.kpVariant
    };

    return JSON.stringify({
      preview: true,
      url: '/api/tkp/preview-pdf',
      body,
      summary: 'ТКП по тендеру #' + plan.tenderId
        + ' · позиций ' + plan.itemsCount
        + ' · без НДС ' + money(plan.subtotal)
        + ' · с НДС ' + money(plan.total),
      hint: 'Скажите «создай ТКП» для сохранения'
    });
  },

  /**
   * What-if пересчёт сметы без записи (пакет G).
   *
   * Не в WRITE_TOOLS: цифры только в ответе. Чтобы закрепить — run_calc /
   * edit_finance с подтверждением.
   *
   * @param {object} db
   * @param {object} user
   * @param {{session_uid?:string, tender_id?:number, overrides?:object}} args
   */
  async preview_calc(db, user, args) {
    const a = args || {};
    const found = await sessionForArgs(db, a, user);
    if (!found.ok) {
      return found.notFound
        ? 'не найдено: ' + found.error
        : 'не удалось: ' + found.error;
    }
    const sess = found.sess;
    const uid = String(sess.session_uid || '');
    const ovr = (a.overrides && typeof a.overrides === 'object' && !Array.isArray(a.overrides))
      ? a.overrides : {};
    if (!Object.keys(ovr).length) {
      return 'не удалось: нужен overrides — хотя бы crews, work_days, '
        + 'shifts_per_day или margin_pct';
    }

    const baselineBuilt = await computeSessionSmetaReadOnly(db, sess, null);
    if (!baselineBuilt.ok) {
      return 'не удалось: ' + baselineBuilt.error;
    }
    const previewBuilt = await computeSessionSmetaReadOnly(db, sess, ovr);
    if (!previewBuilt.ok) {
      return 'не удалось: ' + previewBuilt.error;
    }

    const baseMoney = smetaMoney(baselineBuilt.smeta);
    const prevMoney = smetaMoney(previewBuilt.smeta);
    const st = (sess.stage_state && typeof sess.stage_state === 'object') ? sess.stage_state : {};
    const calc = (st.calc && typeof st.calc === 'object') ? st.calc : {};
    const planObj = (st.calc_plan && typeof st.calc_plan === 'object') ? st.calc_plan : {};
    const baseMeta = {
      work_days: Number(calc.work_days) || Number(planObj.period_days) || null,
      crews: Number(calc.crews) || Number(planObj.max_crews) || null,
      shifts_per_day: Number(calc.shifts_per_day) || Number(planObj.shifts_per_day) || null
    };
    const prevMeta = {
      work_days: previewBuilt.applied.work_days != null
        ? previewBuilt.applied.work_days : baseMeta.work_days,
      crews: previewBuilt.applied.crews != null
        ? previewBuilt.applied.crews : baseMeta.crews,
      shifts_per_day: previewBuilt.applied.shifts_per_day != null
        ? previewBuilt.applied.shifts_per_day : baseMeta.shifts_per_day
    };

    const fmt = (n) => (n == null || !Number.isFinite(Number(n))) ? '—'
      : String(Math.round(Number(n) * 100) / 100);
    const fmtMoney = (n) => (n == null || !Number.isFinite(Number(n))) ? '—'
      : money(Number(n));
    const dlt = (a0, b0) => {
      if (a0 == null || b0 == null) return null;
      return round2(Number(b0) - Number(a0));
    };

    const baseline = Object.assign({}, baseMoney, baseMeta);
    const preview = Object.assign({}, prevMoney, prevMeta, {
      margin: previewBuilt.applied.margin_pct != null
        ? previewBuilt.applied.margin_pct
        : prevMoney.margin
    });
    const delta = {
      cost: dlt(baseline.cost, preview.cost),
      kp_no_vat: dlt(baseline.kp_no_vat, preview.kp_no_vat),
      kp_with_vat: dlt(baseline.kp_with_vat, preview.kp_with_vat),
      margin_pp: (baseline.margin != null && preview.margin != null)
        ? Math.round((preview.margin - baseline.margin) * 10) / 10
        : null
    };

    const table = {
      columns: ['Показатель', 'Сейчас', 'Если так', 'Δ'],
      rows: [
        ['Себестоимость', fmtMoney(baseline.cost), fmtMoney(preview.cost),
          delta.cost == null ? '—' : fmtMoney(delta.cost)],
        ['Цена без НДС', fmtMoney(baseline.kp_no_vat), fmtMoney(preview.kp_no_vat),
          delta.kp_no_vat == null ? '—' : fmtMoney(delta.kp_no_vat)],
        ['Цена с НДС', fmtMoney(baseline.kp_with_vat), fmtMoney(preview.kp_with_vat),
          delta.kp_with_vat == null ? '—' : fmtMoney(delta.kp_with_vat)],
        ['Маржа, %', fmt(baseline.margin), fmt(preview.margin),
          delta.margin_pp == null ? '—' : String(delta.margin_pp)],
        ['Бригады', fmt(baseline.crews), fmt(preview.crews), '—'],
        ['Срок, дн.', fmt(baseline.work_days), fmt(preview.work_days), '—'],
        ['Смен/сутки', fmt(baseline.shifts_per_day), fmt(preview.shifts_per_day), '—']
      ]
    };

    // Мини-график «было/стало» для ленты (пакет D/G): без записи в сессию.
    const chart = {
      chartType: 'bar',
      title: 'What-if: цена без НДС',
      labels: ['Сейчас', 'Если так'],
      series: [{
        name: 'Без НДС',
        values: [
          Number.isFinite(Number(baseline.kp_no_vat)) ? Number(baseline.kp_no_vat) : 0,
          Number.isFinite(Number(preview.kp_no_vat)) ? Number(preview.kp_no_vat) : 0
        ]
      }]
    };

    const ovrBits = Object.keys(previewBuilt.applied).map((k) => k + '=' + previewBuilt.applied[k]);
    return JSON.stringify({
      ok: true,
      saved: false,
      session_uid: uid,
      source: previewBuilt.source,
      overrides: previewBuilt.applied,
      baseline,
      preview,
      delta,
      table,
      chart,
      message: 'What-if без записи в сессию'
        + (ovrBits.length ? ' (' + ovrBits.join(', ') + ')' : '')
        + '. Чтобы закрепить — run_calc или edit_finance.'
    });
  },

  /**
   * Сверка xlsx/csv заказчика с ДВ сессии (пакет H).
   * Только чтение. Строки не выдумываем — только файл + ДВ.
   *
   * @param {object} db
   * @param {object} user
   * @param {object} args
   */
  async diff_customer_xlsx(db, user, args) {
    const a = args || {};
    const found = await sessionForArgs(db, a, user);
    if (!found.ok) {
      return found.notFound
        ? 'не найдено: ' + found.error
        : 'не удалось: ' + found.error;
    }
    const sess = found.sess;
    const st = (sess.stage_state && typeof sess.stage_state === 'object') ? sess.stage_state : {};
    const dvPositions = Array.isArray(st.positions) ? st.positions : [];
    if (!dvPositions.length) {
      return 'не найдено: в сессии нет позиций ДВ — сначала разбор';
    }

    // Файл: document_id / file_path (resolveFormFile) или имя/url в uploads.
    let abs = null;
    let fileLabel = '';
    if (Number(a.document_id) || String(a.file_path || '').trim()) {
      const fileArgs = Object.assign({}, a, {
        tender_id: Number(a.tender_id) || Number(sess.tender_id) || 0,
        pre_tender_id: Number(a.pre_tender_id) || Number(sess.pre_tender_id) || 0
      });
      const hit = await resolveFormFile(db, fileArgs);
      if (!hit.ok) {
        return hit.notFound
          ? 'не найдено: ' + hit.error
          : 'не удалось: ' + hit.error;
      }
      abs = hit.abs;
      fileLabel = hit.name || hit.rel || '';
    } else {
      const ref = {
        tender_id: Number(a.tender_id) || Number(sess.tender_id) || 0,
        pre_tender_id: Number(a.pre_tender_id) || Number(sess.pre_tender_id) || 0
      };
      const hit = await locateUploadFile(db, ref, a.file_name, a.file_url);
      if (!hit.ok) {
        return 'не удалось: ' + hit.error
          + ' — укажи document_id, file_path или file_name';
      }
      abs = hit.abs;
      fileLabel = path.basename(hit.abs) || a.file_name || hit.rel || '';
    }

    if (!abs || !fs.existsSync(abs)) {
      return 'не удалось: файл на диске не найден';
    }
    const ext = path.extname(abs).toLowerCase();
    if (!/\.(xlsx|xlsm|csv)$/i.test(ext)) {
      return 'не удалось: нужен .xlsx/.xlsm/.csv, получен «' + ext + '»';
    }

    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch (e) {
      return 'не удалось прочитать файл — '
        + (e && e.message ? e.message : 'ошибка диска');
    }

    const parsed = await parseCustomerSheetRows(buf, fileLabel || path.basename(abs));
    if (!parsed.ok) return 'не удалось: ' + parsed.error;
    if (!parsed.rows.length) {
      return 'не найдено: в файле нет строк с наименованиями';
    }

    const diffRows = diffDvAgainstCustomer(dvPositions, parsed.rows);
    const counts = { ok: 0, extra: 0, missing: 0, unit_mismatch: 0, volume_mismatch: 0 };
    for (const r of diffRows) {
      if (counts[r.status] != null) counts[r.status] += 1;
    }

    const table = {
      columns: ['Статус', 'Наименование', 'Кол-во заказчика', 'Наше кол-во', 'Ед. зак.', 'Наша ед.'],
      rows: diffRows.map((r) => ([
        r.status,
        r.name,
        r.customer_qty == null ? '—' : r.customer_qty,
        r.our_qty == null ? '—' : r.our_qty,
        r.customer_unit || '—',
        r.our_unit || '—'
      ]))
    };

    return JSON.stringify({
      ok: true,
      session_uid: sess.session_uid,
      file: fileLabel,
      counts,
      rows: diffRows,
      table,
      message: 'Сверка ДВ ↔ «' + fileLabel + '»: ok=' + counts.ok
        + ', extra=' + counts.extra
        + ', missing=' + counts.missing
        + ', unit_mismatch=' + counts.unit_mismatch
        + ', volume_mismatch=' + counts.volume_mismatch
    });
  },

  /**
   * Создание ТКП по тендеру — та же последовательность, что у `POST /api/tkp`
   * (src/routes/tkp.js, 180-347): проверка прав по тендеру, затем INSERT с
   * items как jsonb. Суммы приходят из просчёта РП, не от модели.
   *
   * НЕ создаёт дубль: если по тендеру уже есть ТКП, отвечаем существующим id.
   *
   * @param {object} db
   * @param {object} user
   * @param {{tender_id:number, mode?:'full'|'short'}} args
   */
  async make_tkp(db, user, args) {
    const a = args || {};
    const tenderId = Number(a.tender_id) || 0;
    const preTenderId = Number(a.pre_tender_id) || 0;

    // ── ТКП БЕЗ ОБЪЕКТА (01.12.2026, пункт 3 заказчика) ──────────────────
    // Требование: «обсудили работу или заявку в чате — мне нужно ТКП».
    // Объекта в базе может не быть вовсе, и отказывать здесь нельзя.
    //
    // БД это уже поддерживала: в `tkp` есть `link_type`, и значение
    // 'standalone' используется в `src/routes/tkp.js` (228-231). Обязательное
    // поле только `subject`. Запрет жил ТОЛЬКО в агенте.
    //
    // Права: решение заказчика — «любой, у кого есть доступ к чату».
    // Проверка «только назначенный РП» остаётся для ТКП по тендеру: там
    // объект есть и его надо защищать.
    if (!tenderId && !preTenderId) {
      return makeStandaloneTkp(db, user, a);
    }
    if (!tenderId && preTenderId) {
      return makeTkpForRequest(db, user, preTenderId, a);
    }

    // ── Права ────────────────────────────────────────────────────────────
    // Правило то же, что в assertCanCreateTkpForTender (src/routes/tkp.js, 66):
    // РП — только свой тендер, ТО/HEAD_TO и руководители — без ограничения.
    //
    // ── Дежурный РП и тендеры без владельца (дефект 18.11.2026) ──────────
    // Проверка «только назначенный РП» не учитывала канон D-172: просчёт
    // ведёт ДЕЖУРНЫЙ РП, ручного назначения в системе нет. На проде 1216
    // тендеров из 1298 (93%) имеют пустые responsible_pm_id И
    // calculator_user_id — значит по прежней логике ТКП по ним не мог
    // создать НИКТО. Ровно на этом упал тендер 2161: пользователь дежурный
    // (pm_duty_roster 09–30.11), но оба поля пусты → «создаёт только
    // назначенный РП».
    //
    // Теперь: если РП — текущий дежурный, он считается владельцем любого
    // рабочего тендера, включая бесхозные. Не-дежурный РП по-прежнему
    // ограничен своими тендерами.
    const role = String((user && user.role) || '');
    const privileged = ['ADMIN', 'HEAD_PM', 'TO', 'HEAD_TO',
      'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'].includes(role);
    if (role === 'PM') {
      const owners = await db.query(
        'SELECT responsible_pm_id, calculator_user_id FROM tenders WHERE id = $1',
        [tenderId]
      ).catch(() => ({ rows: [] }));
      const t = owners.rows[0];
      if (!t) return 'не удалось: тендер #' + tenderId + ' не найден';
      const ids = [t.responsible_pm_id, t.calculator_user_id]
        .map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0);
      if (!ids.includes(Number(user.id))) {
        // Не свой — последний шанс: дежурство. Читаем график тем же
        // периодом, что и pm_duty (period_start ≤ сегодня ≤ period_end).
        let onDuty = false;
        try {
          const d = await db.query(
            `SELECT 1 FROM pm_duty_roster
              WHERE pm_user_id = $1
                AND CURRENT_DATE BETWEEN period_start AND period_end
              LIMIT 1`,
            [Number(user.id)]
          );
          onDuty = !!d.rows[0];
        } catch (_) {
          // Таблицы нет или колонки другие — считаем, что не дежурный,
          // чтобы не открыть права шире, чем нужно.
          onDuty = false;
        }
        if (!onDuty) {
          return fail('NO_ACCESS', 'не удалось: ТКП по этому тендеру создаёт только назначенный РП');
        }
      }
    } else if (!privileged) {
      return 'не удалось: роль ' + (role || '—') + ' не может создавать ТКП';
    }

    // ── Дубль: показываем СПИСОК, а не тупик ─────────────────────────────
    // ── Дефект 18.11.2026 (тендер 2161) ──────────────────────────────────
    // Прежний запрос `ORDER BY id DESC LIMIT 1` брал ЛЮБОЕ последнее ТКП, в
    // том числе abandoned: по 2161 лежали #3115 draft + #3109/#3104/#3096
    // abandoned, и модель получала то «#3115 уже есть», то «есть #3096» —
    // в зависимости от того, что успело стать последним. Ответ
    // `{ok:false, existing_id}` ставил РП в тупик: ни списка, ни подсказки,
    // что с вариантом делать.
    //
    // Теперь: отменённые скрываем (решение заказчика), число скрытых отдаём
    // в hidden_count; если после фильтра пусто — создание проходит, потому
    // что «отменённое ТКП» не блокирует новый документ.
    const found = await tkpVariantsForTender(db, tenderId).catch(() => null);
    if (found && found.variants.length) {
      return JSON.stringify({
        ok: false,
        exists: true,
        reason: 'already_exists',
        count: found.variants.length,
        hidden_count: found.hidden_count,
        variants: found.variants,
        message: 'По тендеру уже есть ТКП. Покажи РП список и спроси, какой нужен: открыть, отправить, поправить или создать новый.',
        actions: ['open', 'send', 'edit', 'create_new']
      });
    }

    const plan = await buildTkpPlan(db, tenderId, args && args.mode);
    if (!plan.ok) return 'не удалось: ' + plan.error;

    // Состав колонок — по факту схемы: `final_sum` и `kp_variant` добавлялись
    // вручную на проде и в миграциях отсутствуют, а INSERT «по документации»
    // на непрокаченной базе падает целиком.
    const have = await tableColumns(db, 'tkp');
    const cols = [];
    const vals = [];
    const put = (col, val) => {
      if (!have.has(col)) return;
      cols.push(col);
      vals.push(val);
    };

    put('subject', plan.subject);
    put('tender_id', plan.tenderId);
    put('work_id', null);
    put('pre_tender_id', null);
    put('link_type', 'tender');
    put('customer_name', plan.tender.customer_name || null);
    put('customer_inn', plan.tender.customer_inn || null);
    put('customer_address', plan.tender.customer_address || null);
    put('work_description', plan.description);
    put('contact_person', plan.tender.contact_person || null);
    put('contact_phone', plan.tender.contact_phone || null);
    put('contact_email', plan.tender.contact_email || null);
    put('items', JSON.stringify(plan.items));
    put('total_sum', plan.subtotal);      // без НДС — канон D-173/D-181
    put('final_sum', plan.total);         // с НДС — итог для заказчика
    put('deadline', plan.deadlineText);
    put('validity_days', 30);
    put('payment_terms', plan.paymentTerms);
    put('author_id', Number(user && user.id) || null);
    put('source', 'mimir_agent');
    put('status', 'draft');               // черновик: отправляет РП, не модель
    put('kp_variant', plan.kpVariant);
    // created_at / updated_at НЕ передаём: у обеих колонок есть DEFAULT NOW()
    // (V031). Явное значение Date в TIMESTAMP без таймзоны сдвигает часы на
    // смещение UTC — карточка показывала бы неверное время создания.

    if (!have.has('subject') || !have.has('author_id')) {
      return fail('DB_SCHEMA', 'не удалось: в таблице tkp нет обязательных колонок (subject/author_id)');
    }

    // items — jsonb: параметр приводим к типу, значение остаётся параметром $n.
    const placeholders = cols.map((c, i) => c === 'items' ? '$' + (i + 1) + '::jsonb' : '$' + (i + 1));
    const ins = await db.query(
      `INSERT INTO tkp (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING id, subject`,
      vals
    );
    const row = ins.rows[0];
    if (!row) return 'не удалось: ТКП не создан (INSERT вернул пустую строку)';

    return JSON.stringify({
      ok: true,
      tkp_id: row.id,
      total_sum: plan.subtotal,
      final_sum: plan.total,
      message: 'ТКП создан'
    });
  },

  /**
   * Правка УЖЕ СОЗДАННОГО ТКП.
   *
   * ── Почему только черновик ───────────────────────────────────────────────
   * Отправленный ТКП — это документ, который уже у заказчика. Правка «на
   * месте» сделала бы PDF в базе не тем, что лежит в почте у клиента, и
   * никто бы не узнал, какая версия настоящая. Поэтому `status <> 'draft'` —
   * честный отказ с указанием, что сделать в карточке.
   *
   * ── Почему суммы пересчитываются здесь, а не «принимаются от модели» ────
   * Модель присылает `discount_percent` и тексты. Суммы она не присылает
   * вовсе: `final_sum` считается той же формулой, что у создания
   * (`tkpTotalsAfterDiscount`: копейки → НДС → скидка). Иначе цена в
   * документе разошлась бы с ценой в карточке.
   *
   * ── Линтер ──────────────────────────────────────────────────────────────
   * Тот же `client-doc-lint.lintDraftFields`, что в `buildTkpPlan` и в
   * `POST /api/tkp`: себестоимость, ФОТ, плейсхолдеры и markdown в документ
   * заказчика не попадают. Проверяем ДО UPDATE.
   *
   * @param {object} db
   * @param {object} user
   * @param {{tkp_id:number, patch:object}} args
   */
  async edit_tkp(db, user, args) {
    const id = Number(args && args.tkp_id) || 0;
    if (!id) return fail('NO_ARG', 'не удалось: нужен tkp_id');
    let patch = (args && args.patch && typeof args.patch === 'object') ? args.patch : null;
    if (!patch) return fail('NO_ARG', 'не удалось: нужен patch — что именно менять');

    const have = await tableColumns(db, 'tkp').catch(() => new Set());
    if (!have.size) return fail('DB_SCHEMA', 'не найдено: таблицы tkp нет в этой базе');

    // Колонки читаем по факту: `final_sum` и `discount_percent` на старых
    // контурах могли отсутствовать, и UPDATE «по документации» упал бы.
    const col = (name) => (have.has(name) ? 't.' + name : 'NULL::text');
    const cur = (await db.query(
      `SELECT t.id, ${col('status')} AS status, ${col('subject')} AS subject,
              ${col('items')} AS items, ${col('total_sum')} AS total_sum,
              ${col('final_sum')} AS final_sum, ${col('tender_id')} AS tender_id,
              ${col('work_description')} AS work_description,
              ${col('payment_terms')} AS payment_terms,
              ${col('deadline')} AS deadline,
              ${col('customer_name')} AS customer_name,
              ${col('customer_inn')} AS customer_inn,
              ${col('customer_address')} AS customer_address,
              ${col('contact_person')} AS contact_person,
              ${col('contact_phone')} AS contact_phone,
              ${col('contact_email')} AS contact_email,
              ${col('validity_days')} AS validity_days,
              ${have.has('discount_percent') ? 't.discount_percent' : 'NULL::numeric'} AS discount_percent
         FROM tkp t WHERE t.id = $1 LIMIT 1`,
      [id]
    )).rows[0];
    if (!cur) return 'не найдено: ТКП #' + id + ' отсутствует';

    const status = String(cur.status || 'draft').toLowerCase();
    if (status !== 'draft') {
      return JSON.stringify({
        ok: false,
        id,
        status,
        code: 'not_draft',
        message: 'не удалось: ТКП в статусе «' + status + '» править нельзя — он уже у заказчика. '
          + 'Верните его в черновик в карточке и правьте заново.'
      });
    }

    // ── Что разрешено менять ─────────────────────────────────────────────
    // Белый список, а не «всё, что прислала модель»: `author_id`, `status`,
    // `sent_at` через patch меняться не должны — иначе правка текста тихо
    // переписала бы историю отправки.
    //
    // TEXT_FIELDS объявлен ДО проверки известных ключей: она читает его
    // имена (`Object.keys`). Ниже стоял `const`, а обращение было выше —
    // это TDZ («Cannot access 'TEXT_FIELDS' before initialization»), то есть
    // падение на КАЖДОМ вызове edit_tkp, а не только на неизвестном ключе.
    const TEXT_FIELDS = {
      subject: 500,
      work_description: 4000,
      payment_terms: 2000,
      deadline: 100,
      customer_name: 500,
      customer_inn: 32,
      customer_address: 500,
      contact_person: 255,
      contact_phone: 50,
      contact_email: 255
    };

    // ── Неизвестные и русские ключи (дефект 18.11.2026) ──────────────────
    // Раньше цикл ниже просто не находил ключ вне TEXT_FIELDS и молча
    // пропускал: модель присылала `{"тема":"…"}`, код ничего не менял, а
    // ответ говорил «правка применена». Тот же класс, что в patch_position.
    // Теперь русские синонимы переводятся, а нераспознанное — отказ.
    const EDIT_ALIASES = {
      тема: 'subject', тема_письма: 'subject',
      описание: 'work_description', описание_работ: 'work_description',
      условия_оплаты: 'payment_terms', оплата: 'payment_terms',
      срок: 'deadline', срок_действия: 'validity_days',
      заказчик: 'customer_name', инн: 'customer_inn', адрес: 'customer_address',
      контактное_лицо: 'contact_person', контакт: 'contact_person',
      телефон: 'contact_phone', почта: 'contact_email', email: 'contact_email',
      скидка: 'discount_percent'
    };
    const patchNorm = {};
    const unknownTkpKeys = [];
    for (const k of Object.keys(patch)) {
      const key = String(k).trim();
      const low = key.toLowerCase().replace(/\s+/g, '_');
      if (key === 'rebuild_items') patchNorm[key] = patch[k];
      else if (EDIT_ALIASES[low]) patchNorm[EDIT_ALIASES[low]] = patch[k];
      else patchNorm[key] = patch[k]; // английский оставляем как есть
    }
    {
      const KNOWN = new Set(Object.keys(TEXT_FIELDS)
        .concat(['validity_days', 'discount_percent', 'rebuild_items']));
      for (const k of Object.keys(patchNorm)) {
        if (!KNOWN.has(k)) unknownTkpKeys.push(k);
      }
      if (unknownTkpKeys.length) {
        return 'не удалось: неизвестные поля правки — ' + unknownTkpKeys.join(', ')
          + '. Допустимо: тема, описание работ, условия оплаты, срок, срок действия, '
          + 'заказчик, ИНН, адрес, контактное лицо, телефон, почта, скидка, '
          + 'пересобрать позиции.';
      }
    }
    // Дальше работаем с нормализованным патчем (русские ключи → служебные).
    patch = patchNorm;

    const sets = [];
    const vals = [];
    const before = {};
    const after = {};
    const changed = [];
    const push = (column, value) => {
      if (!have.has(column)) return false;
      vals.push(value);
      sets.push(column + ' = $' + vals.length);
      return true;
    };

    for (const [field, maxLen] of Object.entries(TEXT_FIELDS)) {
      if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
      if (!have.has(field)) continue;
      const raw = patch[field];
      const val = raw == null ? null : String(raw).trim().slice(0, maxLen);
      before[field] = cur[field] == null ? null : String(cur[field]);
      after[field] = val;
      if (String(before[field] == null ? '' : before[field]) === String(val == null ? '' : val)) continue;
      if (push(field, val || null)) changed.push(field);
    }

    // validity_days — INTEGER: границы из карточки ТКП (1..365). Ноль дней
    // напечатал бы «Срок действия: 0 календарных дней».
    if (Object.prototype.hasOwnProperty.call(patch, 'validity_days') && have.has('validity_days')) {
      const n = Math.round(Number(patch.validity_days));
      if (!Number.isFinite(n) || n < 1 || n > 365) {
        return 'не удалось: validity_days — целое от 1 до 365';
      }
      before.validity_days = cur.validity_days != null ? Number(cur.validity_days) : null;
      after.validity_days = n;
      if (Number(before.validity_days) !== n && push('validity_days', n)) changed.push('validity_days');
    }

    // ── Позиции из просчёта ──────────────────────────────────────────────
    // rebuild_items — единственный путь поменять СУММУ базы: позиции берутся
    // из закрытого просчёта РП, а не от модели. Если просчёта нет или он не
    // закрыт, `buildTkpPlan` сам откажет понятным текстом.
    let planApplied = null;
    if (patch.rebuild_items === true && cur.tender_id) {
      const plan = await buildTkpPlan(db, Number(cur.tender_id), 'full');
      if (!plan.ok) return 'не удалось: позиции не пересобраны — ' + plan.error;
      planApplied = plan;
      before.items_subtotal = cur.total_sum != null ? Number(cur.total_sum) : null;
      after.items_subtotal = plan.subtotal;
      if (have.has('items') && push('items', JSON.stringify(plan.items))) {
        changed.push('items');
      }
      // Описание/условия из просчёта НЕ перетираем: РП мог их уже править
      // вручную, и rebuild_items означает «позиции», а не «весь документ».
    } else if (patch.rebuild_items === true && !cur.tender_id) {
      return 'не удалось: ТКП не привязан к тендеру — пересобрать позиции из просчёта не из чего';
    }

    // ── Скидка и итог ────────────────────────────────────────────────────
    // База: пересобранные позиции, иначе текущая total_sum.
    const baseNoVat = planApplied ? planApplied.subtotal
      : (Number(cur.total_sum) || 0);
    const vatPct = tkpVatPct(cur.items);
    const curDiscount = Number(cur.discount_percent) || 0;
    const wantDiscount = Object.prototype.hasOwnProperty.call(patch, 'discount_percent')
      ? Number(patch.discount_percent)
      : curDiscount;
    if (!Number.isFinite(wantDiscount) || wantDiscount < 0 || wantDiscount >= 100) {
      return 'не удалось: discount_percent — проценты от 0 до 99';
    }
    const totals = tkpTotalsAfterDiscount(baseNoVat, vatPct, wantDiscount);

    // Записываем суммы ВСЕГДА, когда менялась база ИЛИ скидка: иначе
    // final_sum остался бы от старой цены и карточка разошлась бы с
    // документом. Когда не менялось ничего из этого — не трогаем, чтобы не
    // перезаписать легаси-пары (final_sum, посчитанный до канона D-181).
    const sumsTouched = !!planApplied
      || Object.prototype.hasOwnProperty.call(patch, 'discount_percent');
    if (sumsTouched) {
      before.total_sum = cur.total_sum != null ? Number(cur.total_sum) : null;
      before.final_sum = cur.final_sum != null ? Number(cur.final_sum) : null;
      before.discount_percent = curDiscount;
      after.total_sum = totals.total_sum;
      after.final_sum = totals.final_sum;
      after.discount_percent = totals.discount_percent;
      if (have.has('total_sum') && Number(cur.total_sum) !== totals.total_sum
        && push('total_sum', totals.total_sum)) changed.push('total_sum');
      if (have.has('discount_percent') && curDiscount !== totals.discount_percent
        && push('discount_percent', totals.discount_percent)) changed.push('discount_percent');
      if (have.has('final_sum') && Number(cur.final_sum) !== totals.final_sum
        && push('final_sum', totals.final_sum)) changed.push('final_sum');
    }

    // ── Линтер клиентского документа ─────────────────────────────────────
    // Проверяем ИТОГОВОЕ состояние (то, что уйдёт заказчику), а не только
    // патч: правка одного поля может сделать текст недопустимым в связке.
    // Позиции берём из пересборки, если она была: иначе линтер проверил бы
    // старые названия, а в документ ушли бы новые.
    {
      const clientLint = require('./client-doc-lint');
      let itemsObj = planApplied ? planApplied.items : cur.items;
      if (typeof itemsObj === 'string') {
        try { itemsObj = JSON.parse(itemsObj); } catch (_) { itemsObj = null; }
      }
      const pick = (k) => (Object.prototype.hasOwnProperty.call(after, k) ? after[k] : cur[k]);
      const probe = clientLint.lintDraftFields({
        subject: pick('subject'),
        work_description: pick('work_description'),
        payment_terms_text: pick('payment_terms'),
        deadline_text: pick('deadline'),
        items: (itemsObj && Array.isArray(itemsObj.items)) ? itemsObj.items : []
      }, { skipNumbers: true });
      if (probe.blocking) {
        const detail = probe.hits
          .filter((h) => h.severity === 'block')
          .map((h) => h.field + ': ' + h.kind + ' «' + h.phrase + '»')
          .slice(0, 5)
          .join('; ');
        return 'не удалось: в тексте ТКП есть недопустимые фрагменты — ' + detail;
      }
    }

    if (!sets.length) {
      // Ничего не поменялось — говорим прямо, а не «сохранено».
      return JSON.stringify({
        ok: true,
        id,
        changed: [],
        before,
        after,
        preview_url: '/api/tkp/' + id + '/pdf',
        message: 'изменений нет: значения совпадают с текущими'
      });
    }

    // updated_at обязателен: карточка сортирует по нему и показывает «когда
    // правили». updated_at = NOW() — требование постановки, но пишем только
    // если колонка есть (на старых контурах её могло не быть).
    if (have.has('updated_at')) sets.push('updated_at = NOW()');

    vals.push(id);
    const upd = await db.query(
      `UPDATE tkp SET ${sets.join(', ')} WHERE id = $${vals.length} AND status = 'draft' RETURNING id`,
      vals
    );
    if (!upd.rows[0]) {
      // Между чтением и UPDATE статус мог смениться — гонка с кнопкой
      // «Отправить». Второй раз проверяем честно, а не пишем «сохранено».
      return JSON.stringify({
        ok: false,
        id,
        code: 'not_draft',
        message: 'не удалось: ТКП перестал быть черновиком во время правки — обновите карточку'
      });
    }

    return JSON.stringify({
      ok: true,
      id,
      changed,
      before,
      after,
      preview_url: '/api/tkp/' + id + '/pdf',
      message: 'ТКП обновлён, проверьте документ'
    });
  },

  /**
   * Отправка ТКП заказчику по почте — необратимое внешнее действие.
   *
   * ── Повторяет `POST /api/tkp/:id/send` (src/routes/tkp.js, 1138-1217) ────
   * HTTP не дёргаем: агент работает в процессе, а сетевой вызов к себе же
   * требует токен РП и ломается при смене порта. Повторяем ПОСЛЕДОВАТЕЛЬНОСТЬ
   * роута, включая проверки:
   *   1. адрес: аргумент email, иначе `contact_email` ТКП (в роуте так же);
   *   2. PDF: full-KP → Puppeteer → (PDFKit в роуте; здесь честный отказ,
   *      потому что отправлять несобранный документ клиенту нельзя);
   *   3. письмо через `crm-mailer.sendCrmEmail` — тот же личный ящик РП и
   *      та же BCC-копия в CRM, что у кнопки в карточке;
   *   4. `status='sent', sent_at=NOW(), sent_by, sent_via='email',
   *      contact_email=<адрес фактической отправки>, updated_at=NOW()`;
   *   5. тендер → «КП отправлено» только из разрешённых статусов;
   *   6. уведомление автору ТКП, если отправлял не он.
   *
   * @param {object} db
   * @param {object} user
   * @param {{tkp_id:number, email?:string, with_signature?:boolean, with_stamp?:boolean}} args
   */
  async send_tkp(db, user, args) {
    const a = args || {};
    const id = Number(a.tkp_id) || 0;
    if (!id) return fail('NO_ARG', 'не удалось: нужен tkp_id');

    const have = await tableColumns(db, 'tkp').catch(() => new Set());
    if (!have.size) return fail('DB_SCHEMA', 'не найдено: таблицы tkp нет в этой базе');
    const col = (name, cast) => (have.has(name) ? 't.' + name : 'NULL::' + (cast || 'text'));

    const tkp = (await db.query(
      `SELECT t.id, ${col('subject')} AS subject, ${col('status')} AS status,
              ${col('kp_variant')} AS kp_variant,
              ${col('contact_email')} AS contact_email,
              ${col('contact_person')} AS contact_person,
              ${col('customer_name')} AS customer_name,
              ${col('total_sum', 'numeric')} AS total_sum,
              ${col('final_sum', 'numeric')} AS final_sum,
              ${col('validity_days', 'integer')} AS validity_days,
              ${col('tender_id', 'integer')} AS tender_id,
              ${col('author_id', 'integer')} AS author_id
         FROM tkp t WHERE t.id = $1 LIMIT 1`,
      [id]
    )).rows[0];
    if (!tkp) return 'не найдено: ТКП #' + id + ' отсутствует';

    const status = String(tkp.status || '').toLowerCase();
    if (status === 'abandoned' || status === 'cancelled' || status === 'canceled') {
      return 'не удалось: ТКП #' + id + ' отменён (' + status + ') — отправлять отменённый документ нельзя';
    }

    const email = String(a.email || tkp.contact_email || '').trim();
    if (!email) {
      return JSON.stringify({
        ok: false,
        id,
        code: 'no_email',
        message: 'не удалось: нужен email получателя — в карточке ТКП адреса нет, укажите его в запросе'
      });
    }
    // Грубая проверка формы обязательна: адрес уходит наружу, и опечатка
    // вроде «ivan@» улетела бы в никуда с «успехом» в ответе.
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return 'не удалось: адрес «' + email + '» не похож на e-mail — письмо не отправлено';
    }

    const pdfOpts = {
      signature: a.with_signature === true,
      stamp: a.with_stamp === true
    };

    let pdfBuf;
    try {
      pdfBuf = await buildTkpPdfBuffer(db, tkp, pdfOpts);
    } catch (e) {
      return 'не удалось: PDF не собран — ' + (e && e.message ? e.message : 'ошибка рендера');
    }

    // Текст письма — как в роуте: сумма без НДС и срок действия.
    const sumStr = tkp.total_sum
      ? money(tkp.total_sum)
      : 'по запросу';
    const emailText = 'Добрый день!\n\nНаправляем Вам технико-коммерческое предложение «'
      + (firstOf(tkp.subject) || 'ТКП') + '».\nСумма: ' + sumStr
      + '\nСрок действия: ' + (Number(tkp.validity_days) || 30) + ' дней'
      + '\n\nС уважением,\nООО «Асгард Сервис»';

    try {
      const crmMailer = require('./crm-mailer');
      await crmMailer.sendCrmEmail(db, Number(user && user.id), {
        to: email,
        subject: 'Коммерческое предложение: ' + (firstOf(tkp.subject) || ('ТКП ' + id)),
        text: emailText,
        attachments: [{
          filename: 'ТКП_' + id + '.pdf',
          content: pdfBuf,
          contentType: 'application/pdf'
        }]
      });
    } catch (e) {
      // Внешняя отправка могла не пройти — статус НЕ меняем. Иначе карточка
      // показала бы «отправлено», а у клиента письма нет.
      return 'не удалось: письмо не отправлено — ' + (e && e.message ? e.message : 'ошибка почты');
    }

    // ── Фиксация факта отправки ──────────────────────────────────────────
    // sent_via есть только на проде (ручные ALTER'ы), поэтому состав SET
    // собираем по фактическим колонкам.
    const sets = [];
    const vals = [];
    const put = (column, value) => {
      if (!have.has(column)) return;
      vals.push(value);
      sets.push(column + ' = $' + vals.length);
    };
    put('status', 'sent');
    put('sent_at', new Date());
    put('sent_by', Number(user && user.id) || null);
    put('sent_via', 'email');
    put('contact_email', email);
    if (have.has('updated_at')) sets.push('updated_at = NOW()');

    let sentAt = null;
    if (sets.length) {
      vals.push(id);
      const upd = await db.query(
        `UPDATE tkp SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING sent_at`,
        vals
      );
      sentAt = upd.rows[0] && upd.rows[0].sent_at ? upd.rows[0].sent_at : null;
    }

    // Тендер уходит в «КП отправлено» только из разрешённых статусов — это
    // ровно тот же список, что в роуте (src/routes/tkp.js, 1200-1206):
    // «Новый» или «В работе» отправкой КП не трогаем.
    if (tkp.tender_id) {
      await db.query(
        `UPDATE tenders SET tender_status = 'КП отправлено', updated_at = NOW()
          WHERE id = $1 AND tender_status IN ('Готово к отправке КП', 'ТКП согласовано')`,
        [Number(tkp.tender_id)]
      ).catch(() => null);
    }

    // Уведомление автору: он ждёт, что письмо уйдёт с его подачи.
    const me = Number(user && user.id) || 0;
    if (tkp.author_id && Number(tkp.author_id) !== me) {
      try {
        const { createNotification } = require('./notify');
        await createNotification(db, {
          user_id: Number(tkp.author_id),
          title: 'ТКП отправлено',
          message: 'ТКП «' + (firstOf(tkp.subject) || '#' + id) + '» отправлено на ' + email,
          type: 'tkp',
          link: '#/tkp?id=' + id
        });
      } catch (_) { /* уведомление не должно отменять отправку */ }
    }

    return JSON.stringify({
      ok: true,
      id,
      email,
      sent_at: sentAt || new Date().toISOString(),
      preview_url: '/api/tkp/' + id + '/pdf',
      message: 'ТКП отправлен'
    });
  },

  /**
   * Письмо контрагенту: создаём ЧЕРНОВИК с исходящим номером и НЕ отправляем.
   *
   * Отправку делает РП кнопкой в композере (`POST /api/letter/:id/send-email`).
   * Здесь — та же последовательность, что в `createCorrespondence` +
   * `finalizeCorrespondence` (src/services/correspondence.js): письмо пишется
   * как outgoing, затем номер выдаёт сквозной счётчик `АС-ГГГГ-ММ-N`.
   *
   * @param {object} db
   * @param {object} user
   * @param {{tender_id?:number, pre_tender_id?:number, kind?:'official'|'plain',
   *          subject:string, body?:string, to_email?:string}} args
   */
  async send_letter(db, user, args) {
    const a = args || {};
    // subject — VARCHAR(500), doc_title — VARCHAR(255). Обрезаем здесь, иначе
    // длинная тема от модели валит INSERT по длине колонки.
    const subject = String(a.subject || '').trim().slice(0, 500);
    if (!subject) return fail('NO_ARG', 'не удалось: нужна тема письма (subject)');

    const kindRaw = String(a.kind || 'official').toLowerCase();
    // Виды писем из справочника settings.letter_kinds (V251). `official` —
    // псевдоним «информационного»: так инструмент звали до 23.11.2026, и
    // ломать старые запросы нельзя.
    const LETTER_KINDS = ['clarification', 'request', 'response', 'notification',
      'claim', 'warranty', 'cover', 'information', 'free', 'obs_payment'];
    let kind = 'information';
    if (kindRaw === 'plain') kind = 'free';
    else if (kindRaw === 'official') kind = 'information';
    else if (LETTER_KINDS.indexOf(kindRaw) >= 0) kind = kindRaw;
    else {
      return 'не удалось: неизвестный вид письма «' + kindRaw + '». Доступны: official, plain, '
        + LETTER_KINDS.join(', ');
    }
    // Простое письмо и свободное — рабочая переписка: без подписи и печати.
    const isPlain = kind === 'free';

    // ── Адресат — ДО тела (03.12.2026) ──────────────────────────────────
    // Было наоборот, и на письмо без адресата инструмент отвечал «пустое
    // тело письма» с кодом INTERNAL: РП видел внутреннюю ошибку вместо
    // «укажи получателя». Порядок проверок — часть контракта отказа.
    const hasRef = Number(a.tender_id) > 0 || Number(a.pre_tender_id) > 0;
    if (!hasRef && !String(a.to_email || '').trim() && !String(a.to_name || '').trim()) {
      return fail('NO_ARG', 'не удалось: не указан адресат — нужен tender_id, pre_tender_id или to_email');
    }
    // Тело нужно для черновика, но без адресата проверять его незачем.
    const text = String(a.body || '').trim();
    if (!text) return fail('NO_ARG', 'не удалось: пустое тело письма (body)');

    const recipient = await letterRecipient(db, a);
    if (!recipient.ok) return 'не удалось: ' + recipient.error;

    const toEmail = String(a.to_email || recipient.email || '').trim() || null;
    const tenderId = Number(a.tender_id) || null;
    const preTenderId = Number(a.pre_tender_id) || null;

    const correspondence = require('./correspondence');
    const letterKinds = require('./letter/letter-kinds');
    const userId = Number(user && user.id) || null;

    // Тип письма — из справочника settings.letter_kinds (V251). Заголовок и
    // подзаголовок вида печатаются на бланке; `free` — без заголовка вовсе.
    let kindRow = null;
    try {
      kindRow = await letterKinds.getKindByKey(db, kind);
    } catch (_) { kindRow = null; }

    // ── Подпись и печать ─────────────────────────────────────────────────
    // По умолчанию включены у всего, кроме простого письма: официальный
    // документ без подписи получатель не примет. РП может отключить явно —
    // `signature_on: false` / `stamp_on: false` главнее умолчания.
    const signatureOn = a.signature_on === false ? false : !isPlain;
    const stampOn = a.stamp_on === false ? false : !isPlain;

    // ── Официальное и простое ────────────────────────────────────────────
    // Официальное: тип «информационное письмо» (заголовок + подзаголовок на
    // бланке), подпись и печать включены.
    // Простое: letter_kind='free', без подписи и печати.
    //
    // ЧЕСТНОЕ ограничение рендерера: и `letter/pdf-letter.js`, и
    // `letter/docx-letter.js` рисуют фирменный бланк (логотип + реквизиты)
    // ВСЕГДА — параметра «без бланка» в них нет. Поэтому у простого письма
    // отключается то, что действительно отключается (подпись, печать,
    // заголовок типа документа), а шапка бланка остаётся: убрать её можно
    // только правкой рендерера, а не флагом инструмента. Об этом сказано в
    // ответе инструмента, чтобы РП не ждал «чистого листа».
    // Заголовок вида — на бланк. `free` печатается без заголовка, остальные
    // виды берут его из справочника (УВЕДОМЛЕНИЕ, ПРЕТЕНЗИЯ, ЗАПРОС…).
    // Раньше любой вид, кроме official, давал пустой заголовок — и письмо
    // уходило без указания, что это, собственно, претензия.
    const kindTitle = firstOf(kindRow && kindRow.title) || '';
    const docTitle = (kind === 'free' ? '' : (kindTitle || subject)).slice(0, 255) || null;
    const docSub = (kind === 'free' ? '' : (firstOf(kindRow && kindRow.sub) || '')).slice(0, 255) || null;

    const noteParts = [];
    if (toEmail) noteParts.push('Кому: ' + toEmail);
    noteParts.push('черновик Мимира — не отправлено');
    if (kind !== 'free') noteParts.push('вид: ' + (kindTitle || kind));

    let created;
    // ── Адаптер транзакций (дефект 18.11.2026) ────────────────────────
    // `correspondence.createCorrespondence` и `obs-letter-registry` зовут
    // `db.transaction(fn)` — метод пула Fastify (@fastify/postgres). Агент
    // получает обычный `pg.Client`, у которого такого метода нет: письмо
    // падало с «database.transaction is not a function».
    // Даём функцию с той же семантикой: BEGIN → fn(client) → COMMIT,
    // при ошибке ROLLBACK. Клиент тот же, поэтому запросы внутри видят
    // незакоммиченные строки.
    // ВАЖНО: объявлен ВНЕ try — нужен и для finalize ниже.
    const txDb = db && typeof db.transaction === 'function'
      ? db
      : Object.assign(Object.create(db || {}), {
        async transaction(fn) {
          // D-458: всё на ОДНОМ соединении. Раньше BEGIN/COMMIT шли через
          // db.query — пул отдавал разные соединения, и ROLLBACK откатывал
          // пустую транзакцию чужой сессии.
          const client = await db.connect();
          try {
            await client.query('BEGIN');
            const res = await fn(client);
            await client.query('COMMIT');
            return res;
          } catch (e) {
            try { await client.query('ROLLBACK'); } catch (_) { /* dead client */ }
            throw e;
          } finally {
            client.release();
          }
        }
      });

    try {
      created = await correspondence.createCorrespondence(txDb, {
        direction: 'outgoing',
        date: new Date(),
        subject,
        body: text,
        body_html: plainToHtml(text),
        counterparty: recipient.counterparty ? String(recipient.counterparty).slice(0, 500) : null,
        contact_person: a.to_name ? String(a.to_name).slice(0, 255) : null,
        note: noteParts.join(' · '),
        doc_type: 'letter',
        letter_kind: kind,
        doc_title: docTitle,
        doc_sub: docSub,
        tender_id: tenderId,
        pre_tender_id: preTenderId,
        // Подпись и печать — из флагов (по умолчанию включены у всего, кроме
        // простого письма). Шапка бланка остаётся всегда: параметра «без
        // бланка» в рендерере нет, см. комментарий выше.
        signature_on: signatureOn,
        stamp_on: stampOn,
        signing_status: 'draft',
        created_by: userId
      }, { userId });
    } catch (e) {
      return 'не удалось: письмо не создано — ' + (e && e.message ? e.message : 'неизвестная ошибка');
    }

    const doc = created && created.item;
    if (!doc || !doc.id) return fail('FILE_IO', 'не удалось: письмо не создано (запись не вернулась)');

    // Номер выдаёт finalize: до него письмо — черновик без Исх. №.
    let number = null;
    try {
      const fin = await correspondence.finalizeCorrespondence(txDb, doc.id, { userId });
      number = fin && fin.number ? fin.number : null;
    } catch (e) {
      // Письмо осталось черновиком без номера — это не повод его терять.
      return JSON.stringify({
        ok: false,
        letter_id: doc.id,
        number: null,
        preview_url: '/api/letter/' + doc.id + '/render/pdf',
        message: 'Письмо создано, но номер не выдан: ' + (e && e.message ? e.message : 'неизвестная ошибка')
          + '. Номер можно выдать в композере кнопкой «Финализировать»'
      });
    }

    // ── Отправка (по просьбе РП, отдельным флагом) ──────────────────────────
    // По умолчанию письмо остаётся ЧЕРНОВИКОМ: отправка наружу — необратимое
    // действие, и оно не должно случаться «заодно». `send_email: true` —
    // осознанное решение РП, подтверждённое карточкой действия.
    let sent = null;
    if (a.send_email === true) {
      if (!toEmail) {
        return JSON.stringify({
          ok: true,
          letter_id: doc.id,
          number: number || 'б/н',
          kind,
          sent: false,
          preview_url: '/api/letter/' + doc.id + '/render/pdf',
          message: 'Письмо готово (исх. № ' + (number || 'б/н') + '), но не отправлено: '
            + 'у получателя нет e-mail. Укажите to_email — отправлю.'
        });
      }
      // ── Почему через роут, а не своей сборкой ─────────────────────────────
      // Отправка живёт в `POST /api/letter/:id/send-email` и содержит то, что
      // нельзя продублировать без расхождений: выбор транспорта (личный ящик
      // пользователя → общий ящик → SMTP из окружения), расшифровку пароля,
      // вложения PDF+DOCX со подписью и печатью, привязку связанных файлов.
      // Копия этой логики в агенте разошлась бы с композером при первой правке.
      //
      // Вызываем зарегистрированный обработчик через `fastify.inject`: это тот
      // же код, что у кнопки, с теми же проверками и той же записью в лог.
      try {
        const server = (db && db.__fastify) || (a.__fastify) || null;
        if (!server || typeof server.inject !== 'function') {
          return JSON.stringify({
            ok: true,
            letter_id: doc.id,
            number: number || 'б/н',
            kind,
            sent: false,
            preview_url: '/api/letter/' + doc.id + '/render/pdf',
            word_url: '/api/letter/' + doc.id + '/render/docx',
            message: 'Письмо готово, исх. № ' + (number || 'б/н')
              + '. Автоотправка недоступна в этом режиме — отправьте кнопкой в композере.'
          });
        }
        const resp = await server.inject({
          method: 'POST',
          url: '/api/letter/' + doc.id + '/send-email',
          payload: { to: toEmail, attach_pdf: true, attach_docx: true },
          // Отправляем от имени того же пользователя: RBAC и выбор его личного
          // ящика должны совпадать с ручной отправкой.
          headers: { authorization: 'Bearer ' + (a.__token || '') }
        });
        if (resp.statusCode >= 400) {
          let msg = 'ошибка отправки';
          try { msg = JSON.parse(resp.body).error || msg; } catch (_) { /* не JSON */ }
          return JSON.stringify({
            ok: false,
            letter_id: doc.id,
            number: number || 'б/н',
            kind,
            sent: false,
            preview_url: '/api/letter/' + doc.id + '/render/pdf',
            message: 'Письмо создано (исх. № ' + (number || 'б/н') + '), но НЕ отправлено: '
              + msg + '. Отправьте кнопкой в композере, когда устраните причину.'
          });
        }
        try { sent = JSON.parse(resp.body); } catch (_) { sent = { ok: true }; }
      } catch (e) {
        return JSON.stringify({
          ok: false,
          letter_id: doc.id,
          number: number || 'б/н',
          kind,
          sent: false,
          preview_url: '/api/letter/' + doc.id + '/render/pdf',
          message: 'Письмо создано (исх. № ' + (number || 'б/н') + '), но НЕ отправлено: '
            + (e && e.message ? e.message : 'ошибка отправки')
            + '. Отправьте кнопкой в композере.'
        });
      }
    }

    return JSON.stringify({
      ok: true,
      letter_id: doc.id,
      number: number || 'б/н',
      kind,
      kind_title: kindTitle || null,
      signature_on: signatureOn,
      stamp_on: stampOn,
      to_email: toEmail,
      sent: !!(sent && (sent.sent || sent.messageId || sent.ok)),
      preview_url: '/api/letter/' + doc.id + '/render/pdf',
      word_url: '/api/letter/' + doc.id + '/render/docx',
      message: 'Письмо' + (kindTitle ? ' «' + kindTitle + '»' : '')
        + ' готово, исх. № ' + (number || 'б/н')
        + (signatureOn ? ', с подписью' : ', без подписи')
        + (stampOn ? ' и печатью' : '')
        + (a.send_email === true ? ' — отправлено на ' + toEmail : ' — черновик, проверьте и отправьте')
    });
  },

  // ═════════════════════════════════════════════════════════════════════════
  // ПИСЬМО ОБС К СЧЁТУ (этап 0р, 23.11.2026)
  // ═════════════════════════════════════════════════════════════════════════
  /**
   * Письмо ОБС к счёту как основание платежа.
   *
   * ── Почему через реестр, а не своей сборкой ──────────────────────────────
   * `obs-letter-registry.saveObsLetter` уже делает всё, что требует
   * бухгалтерия: сквозной исходящий номер внутри транзакции (номер не
   * «сгорит», если рендер упадёт), проверку лимита существенности по договору
   * субподряда ДО выдачи номера, идемпотентность (повторный клик не выпускает
   * второе письмо), перевод контура счёта на ОБС, запись в correspondence,
   * doc_registry и генерацию PDF + DOCX. Своя копия этой логики разошлась бы
   * с десктопом при первой же правке — ровно класс D-397.
   *
   * Права: контур оплаты и договор меняет только бухгалтерия/админ, как в
   * `PATCH /:id/payment-source`. Письмо может писать и РП — но его сохранение
   * не должно молча переводить счёт на ОБС в обход этого правила.
   */
  async make_obs_letter(db, user, args) {
    const a = args || {};

    // ── Три режима (01.12.2026, пункт 3 заказчика, этап 19б) ──────────────
    // Требование: «ОБС не только к счёту, но и по шаблону сотрудника, и
    // просто с нуля — на бланке, в корреспонденцию, в чат».
    //
    // Раньше инструмент без `invoice_doc_id` отказывал сразу. Теперь:
    //   invoice  — по счёту (как было);
    //   template — по образцу сотрудника: структура сохраняется, реквизиты
    //              подставляются;
    //   free     — «сделай письмо ОБС, внеси вот это»: собираем сами.
    //
    // Режимы template и free НЕ проверяют лимит субподряда: это письмо-
    // основание, а не платёжное, суммы из договора к нему не относятся.
    const invoiceDocId = Number(a.invoice_doc_id) || 0;
    const modeRaw = String(a.mode || '').toLowerCase();
    const mode = invoiceDocId ? 'invoice'
      : (modeRaw === 'free' ? 'free'
        : (modeRaw === 'template' || a.template_text || a.template ? 'template' : 'invoice'));

    if (mode !== 'invoice') {
      return makeObsLetterByTemplate(db, user, a, mode);
    }

    const docId = invoiceDocId;
    if (!docId) {
      return 'не удалось: нужен invoice_doc_id — ID счёта в doc_registry. '
        + 'Найди его через get_invoices или query_data по doc_registry. '
        + 'Если письмо не к счёту — передай mode="free" (с нуля) или '
        + 'mode="template" с template_text (по образцу).';
    }

    // ── Счёт: читаем до транзакции, чтобы отказ был внятным ────────────────
    // Имена колонок — из живой схемы (проверено 23.11.2026): в doc_registry
    // это `invoice_number`/`invoice_date`/`counterparty_name`, а не
    // `doc_number`/`doc_date`/`counterparty`. Запрос по «документационным»
    // именам падал с «column does not exist» — и РП видел «ошибка БД»
    // вместо письма.
    let inv = null;
    try {
      inv = (await db.query(
        `SELECT id, invoice_number, invoice_date, amount_gross, amount_net,
                vat_rate, vat_amount, payment_source, obs_account_id,
                subcontract_id, obs_letter_doc_id, counterparty_name
           FROM doc_registry
          WHERE id = $1 AND deleted_at IS NULL LIMIT 1`, [docId]
      )).rows[0];
    } catch (e) {
      return 'не удалось: счёт не прочитан — ' + (e && e.message ? e.message : 'ошибка БД');
    }
    if (!inv) return 'не найдено: счёта #' + docId + ' нет или он удалён';

    // Счёт на расчётном счёте письма ОБС не требует. Это не отказ в доступе,
    // а факт про документ — говорим прямо, чтобы РП не искал ошибку.
    const wantsObs = a.obs_account_id != null && a.obs_account_id !== ''
      || (a.payment_source && String(a.payment_source).toLowerCase() === 'obs');
    if (inv.payment_source !== 'obs' && !wantsObs) {
      return 'не требуется: счёт ' + (inv.invoice_number || '#' + docId)
        + ' оплачивается с расчётного счёта — письмо ОБС к нему не пишется. '
        + 'Если счёт всё-таки по ОБС, укажите obs_account_id.';
    }

    // Право менять контур/договор: как в роуте десктопа (ADMIN + BUH).
    const role = String((user && user.role) || '').toUpperCase();
    const canSetContour = role === 'ADMIN' || role === 'BUH';

    // Уже есть письмо — не плодим второе без явного пересоздания.
    const wantsRecalc = a.recalc === true;
    if (inv.obs_letter_doc_id && !wantsRecalc) {
      let corr = null;
      try {
        corr = (await db.query(
          `SELECT id, number, date FROM correspondence
            WHERE obs_invoice_doc_id = $1 AND deleted_at IS NULL
            ORDER BY id DESC LIMIT 1`, [docId]
        )).rows[0];
      } catch (_) { corr = null; }
      return JSON.stringify({
        ok: true,
        reused: true,
        letter_doc_id: inv.obs_letter_doc_id,
        correspondence_id: corr ? corr.id : null,
        number: corr ? corr.number : null,
        preview_url: inv.obs_letter_doc_id
          ? '/api/doc-registry/' + inv.obs_letter_doc_id + '/letter-file' : null,
        message: 'Письмо ОБС по этому счёту уже есть'
          + (corr && corr.number ? ' (исх. № ' + corr.number + ')' : '')
          + '. Нужно новое — вызови с recalc=true, тогда прежнее заменится.'
      });
    }

    // ── Payload: только то, что реально указал РП ────────────────────────
    // Пустые значения НЕ передаём: сервис сам возьмёт их из счёта. Передать
    // '' значило бы «сотри значение счёта» — тихая потеря данных.
    const payload = {};
    if (a.invoice_number != null && String(a.invoice_number).trim()) {
      payload.invoice_number = String(a.invoice_number).trim();
    }
    if (a.invoice_date != null && String(a.invoice_date).trim()) {
      payload.invoice_date = String(a.invoice_date).trim();
    }
    if (a.amount_gross != null && a.amount_gross !== '') {
      const v = Number(a.amount_gross);
      if (!Number.isFinite(v) || v <= 0) {
        return 'не удалось: сумма счёта должна быть больше нуля (amount_gross)';
      }
      payload.amount_gross = v;
    }
    if (a.vat_rate != null && a.vat_rate !== '') {
      const vr = Number(a.vat_rate);
      if (!Number.isFinite(vr) || vr < 0) return 'не удалось: ставка НДС должна быть числом ≥ 0';
      payload.vat_rate = vr;
    }
    if (a.vat_amount != null && a.vat_amount !== '') {
      const va = Number(a.vat_amount);
      if (!Number.isFinite(va) || va < 0) return 'не удалось: сумма НДС должна быть числом ≥ 0';
      payload.vat_amount = va;
    }
    if (Array.isArray(a.items) && a.items.length) {
      const clean = a.items.map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
      if (clean.length) payload.items = clean;
    }
    if (a.letter_date != null && String(a.letter_date).trim()) {
      payload.letter_date = String(a.letter_date).trim();
    }
    if (a.obs_account_id != null && a.obs_account_id !== '') {
      payload.obs_account_id = Number(a.obs_account_id);
    }
    // Договор: без права менять контура молча подставить чужой нельзя —
    // письмо ссылалось бы на один договор, а лимит расходовался по другому.
    if (a.subcontract_id != null && a.subcontract_id !== '') {
      if (canSetContour) payload.subcontract_id = Number(a.subcontract_id);
      else if (Number(a.subcontract_id) !== Number(inv.subcontract_id || 0)) {
        return 'нельзя: договор субподряда меняет только бухгалтерия или админ. '
          + 'В счёте указан договор ' + (inv.subcontract_id ? '#' + inv.subcontract_id : 'не указан')
          + ' — письмо будет по нему.';
      }
    }

    const registry = require('./obs-letter-registry');
    const txDb = db && typeof db.transaction === 'function'
      ? db
      : Object.assign(Object.create(db || {}), {
        async transaction(fn) {
          // D-458: всё на ОДНОМ соединении. Раньше BEGIN/COMMIT шли через
          // db.query — пул отдавал разные соединения, и ROLLBACK откатывал
          // пустую транзакцию чужой сессии.
          const client = await db.connect();
          try {
            await client.query('BEGIN');
            const res = await fn(client);
            await client.query('COMMIT');
            return res;
          } catch (e) {
            try { await client.query('ROLLBACK'); } catch (_) { /* dead client */ }
            throw e;
          } finally {
            client.release();
          }
        }
      });

    // Письмо существует и просят пересоздать — заменяем прежнее, а не плодим.
    const forceObsContour = wantsObs && inv.payment_source !== 'obs';
    let res = null;
    try {
      if (wantsRecalc && inv.obs_letter_doc_id) {
        res = await registry.recreateObsLetter(txDb, docId, payload, {
          userId: Number(user && user.id) || null,
          canSetContour,
          forceObsContour
        });
      } else {
        res = await registry.saveObsLetter(txDb, docId, payload, {
          userId: Number(user && user.id) || null,
          canSetContour,
          forceObsContour
        });
      }
    } catch (e) {
      // Отказы сервиса — не «ошибка сервера», а решение: не хватает лимита,
      // договор деактивирован, ОБС-счёт отключён. Отдаём текст как есть,
      // вместе с числами: РП должен видеть, СКОЛЬКО не хватает.
      const msg = String((e && e.message) || 'не удалось сформировать письмо');
      if (e && e.statusCode && e.statusCode < 500) {
        const extra = e.limit
          ? ' Не хватает ' + Number(e.limit.short_by || 0).toLocaleString('ru-RU')
            + ' ₽ (лимит ' + Number(e.limit.limit_amount || 0).toLocaleString('ru-RU')
            + ' ₽, использовано ' + Number(e.limit.spent_amount || 0).toLocaleString('ru-RU') + ' ₽).'
          : '';
        return 'не удалось: ' + msg + '.' + extra;
      }
      return 'не удалось: письмо не сформировано — ' + msg;
    }
    if (!res) return 'не удалось: письмо не сформировано (сервис не вернул результат)';

    // Файлы: у сервиса они уже на диске. Даём ссылки, а не голое «готово» —
    // РП должен сразу открыть Word или PDF и посмотреть глазами.
    //
    // Формат `attachments` письма ОБС (проверено 23.11.2026):
    //   [{ url: '/api/doc-registry/2286/letter-file',
    //      kind: 'obs_letter', name: 'ОБС_40553_АС-2026-11-164.pdf' }]
    // То есть url — это API-эндпоинт, а РАСШИРЕНИЕ лежит в `name`. Искать
    // `.pdf` в url бессмысленно: там всегда `letter-file`, и pdf_url выходил
    // null при живом PDF в карточке. Ищем по name, с запасным вариантом по
    // kind, если имя не пришло.
    const letterDocId = res.letter_doc_id || null;
    const wordUrl = letterDocId ? '/api/doc-registry/' + letterDocId + '/letter-file' : null;
    let pdfUrl = null;
    try {
      if (letterDocId) {
        const att = (await db.query(
          'SELECT attachments FROM doc_registry WHERE id = $1', [letterDocId]
        )).rows[0];
        let arr = att && att.attachments ? att.attachments : [];
        if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch (_) { arr = []; } }
        const items = Array.isArray(arr) ? arr : [];
        const pdf = items.find((x) => /\.pdf$/i.test(String((x && x.name) || '')))
          || items.find((x) => /pdf/i.test(String((x && (x.kind || x.mime)) || '')));
        if (pdf && pdf.url) pdfUrl = pdf.url;
        else if (letterDocId) pdfUrl = '/api/doc-registry/' + letterDocId + '/letter-file';
      }
    } catch (_) { /* ссылки не критичны */ }

    return JSON.stringify({
      ok: true,
      reused: res.reused === true,
      letter_doc_id: letterDocId,
      correspondence_id: res.correspondence_id || null,
      number: res.number || null,
      date: res.date || null,
      file_url: res.file_url || null,
      pdf_url: pdfUrl,
      word_url: wordUrl,
      obs_account_id: res.obs_account_id || null,
      subcontract_id: res.subcontract_id || null,
      message: (res.reused ? 'Письмо уже было' : 'Письмо ОБС готово')
        + (res.number ? ', исх. № ' + res.number : '')
        + '. Word и PDF лежат в карточке счёта — откройте и проверьте перед отправкой.'
    });
  },

  // ═════════════════════════════════════════════════════════════════════════
  // ФОРМЫ ЗАКАЗЧИКА (этап 0ц, 23.11.2026)
  // ═════════════════════════════════════════════════════════════════════════
  /**
   * Найти формы заявки в документах тендера.
   *
   * Фильтр по ИМЕНИ, а не по типу: загрузчик ставит `type='Документ'` почти
   * всему, а «заявка», «анкета», «согласие» — это как раз слова в имени файла.
   * ТЗ и сметы под фильтр не попадают: они тоже .docx/.xlsx, но РП их не
   * заполняет.
   */
  async list_forms(db, user, args) {
    const tenderId = Number(args && args.tender_id) || 0;
    if (!tenderId) return fail('NO_ARG', 'не удалось: нужен tender_id');

    const have = await tableColumns(db, 'documents');
    if (!have.size) return fail('DB_SCHEMA', 'не найдено: таблицы documents нет в этой базе');

    const sel = ['id', 'filename', 'original_name',
      have.has('size') ? 'size' : 'NULL::integer AS size',
      have.has('mime_type') ? 'mime_type' : 'NULL::text AS mime_type',
      have.has('created_at') ? 'created_at' : 'NULL::timestamp AS created_at'
    ].join(', ');
    const rows = (await db.query(
      `SELECT ${sel} FROM documents WHERE tender_id = $1 ORDER BY id DESC`,
      [tenderId]
    )).rows;

    const forms = [];
    const others = [];
    for (const r of rows) {
      const name = String(r.original_name || r.filename || '');
      const ext = path.extname(name).toLowerCase();
      if (!/^\.(docx?|xlsx?|xlsm)$/.test(ext)) continue;
      const rec = {
        document_id: r.id,
        name,
        ext,
        size: Number(r.size) || 0,
        // Бинарные .doc/.xls нельзя править вслепую — помечаем сразу, чтобы
        // модель не обещала РП заполнить то, что технически не выйдет.
        // .xlsm НЕ редактируется: ExcelJS пишет OOXML без vbaProject.bin, и
        // макросы заказчика теряются. Пометка должна совпадать с отказом
        // fill_form (дефект F3 аудита).
        editable: ext === '.docx' || ext === '.xlsx',
        is_form: looksLikeFormName(name)
      };
      if (rec.is_form) forms.push(rec);
      else others.push(rec);
    }

    if (!forms.length && !others.length) {
      return 'В тендере #' + tenderId + ' нет ни одного Word/Excel файла — заполнять нечего. '
        + 'Если форма пришла письмом, сначала загрузите её в карточку.';
    }

    const out = [];
    out.push('Формы тендера #' + tenderId + ': ' + forms.length
      + (others.length ? ' (плюс ' + others.length + ' других Word/Excel)' : ''));
    forms.slice(0, 20).forEach((f, i) => {
      out.push('  ' + (i + 1) + '. ' + f.name.slice(0, 90)
        + ' · document_id=' + f.document_id
        + (f.editable ? '' : ' · НЕ РЕДАКТИРУЕТСЯ ('
          + (f.ext === '.xlsm' ? '.xlsm: макросы' : '.doc/.xls') + ')'));
    });
    if (!forms.length) {
      out.push('  По имени формы не нашлись. Кандидаты среди Word/Excel:');
      others.slice(0, 10).forEach((f, i) => {
        out.push('    ' + (i + 1) + '. ' + f.name.slice(0, 90) + ' · document_id=' + f.document_id
          + (f.editable ? '' : ' · НЕ РЕДАКТИРУЕТСЯ ('
            + (String(f.ext) === '.xlsm' ? '.xlsm: макросы' : '.doc/.xls') + ')'));
      });
    }
    out.push('\nДальше: analyze_form с document_id — разбор полей ПЕРЕД заполнением.');
    return clip(out.join('\n'));
  },

  /**
   * Разбор формы: какие поля распознаны и что заполнится.
   * Ничего не пишет — РП видит разбор и решает.
   */
  async analyze_form(db, user, args) {
    const a = args || {};
    const tenderId = Number(a.tender_id) || 0;

    // ── Тендер необязателен (решение 05.12.2026) ─────────────────────────
    // См. комментарий в `analyze_form`: заполнение файла без привязки к
    // карточке — обычный сценарий, а не ошибка. Реквизиты берутся из
    // профиля компании и `values`.
    const file = await resolveFormFile(db, a);
    if (!file.ok) return 'не удалось: ' + file.error;

    const bufRes = readFormBuffer(file.abs);
    if (!bufRes.ok) return 'не удалось: ' + bufRes.error;

    const formFiller = require('./form-filler');
    const res = await formFiller.analyzeForm(bufRes.buffer, file.ext || path.extname(file.abs), {
      db,
      tenderId,
      name: file.name
    });
    if (!res.ok) return 'не удалось: ' + res.error;

    const out = [];
    out.push('Форма «' + file.name + '» (' + res.kind + ', '
      + (res.detected === 'placeholder' ? 'плейсхолдеры' : 'подписи полей') + ')');
    out.push('Полей найдено: ' + res.total
      + ' · заполнится автоматически: ' + res.auto_fillable
      + ' · нужно вручную: ' + res.need_manual);

    res.fields.slice(0, 30).forEach((f, i) => {
      const mark = f.has_value ? '✓' : '—';
      out.push('  ' + (i + 1) + '. ' + mark + ' ' + String(f.label).slice(0, 70)
        + ' → ' + (f.key || 'не сопоставлено')
        + (f.where ? ' (' + f.where + ')' : ''));
    });
    if (res.fields.length > 30) out.push('  …и ещё ' + (res.fields.length - 30) + ' полей');
    if (res.unmatched && res.unmatched.length) {
      out.push('\nНе сопоставлено (' + res.unmatched.length + '): '
        + res.unmatched.slice(0, 8).join('; ')
        + (res.unmatched.length > 8 ? ' …' : ''));
    }
    if (res.warnings && res.warnings.length) {
      out.push('Замечания: ' + res.warnings.slice(0, 6).join('; '));
    }
    out.push('\nЧтобы заполнить — fill_form с тем же document_id (потребует подтверждения).');
    return clip(out.join('\n'));
  },

  /**
   * Заполнить форму и положить в карточку.
   *
   * Кладём через `saveDocumentsForEntity` — тот же путь, что у смет и отчётов,
   * поэтому файл сразу виден в карточке тендера. Своего каталога не заводим:
   * иначе документ окажется там, куда UI не смотрит.
   */
  async fill_form(db, user, args) {
    const a = args || {};
    const tenderId = Number(a.tender_id) || 0;

    // ── Тендер необязателен (решение 05.12.2026) ─────────────────────────
    // «В 50% случаев пользователи просят заполнить файлы просто для работы
    // без тендера». Раньше инструмент отказывал сразу: «нужен tender_id —
    // источник данных». Без тендера заполняем реквизитами нашей компании
    // (`settings.company_profile`) и значениями, которые назвал РП.
    //
    // Проверять `tender_id` на существование не нужно: `buildData` вернёт
    // честный отказ, если такой тендер не найден.

    const file = await resolveFormFile(db, a);
    if (!file.ok) return 'не удалось: ' + file.error;

    const bufRes = readFormBuffer(file.abs);
    if (!bufRes.ok) return 'не удалось: ' + bufRes.error;

    const formFiller = require('./form-filler');

    // ── Ручные значения от РП (05.12.2026) ────────────────────────────────
    // «Впиши ИНН 7701234567» — обычная просьба, когда в базе этого нет или
    // значение своё. `values` — объект «подпись поля → значение», идёт в
    // mapping и перекрывает авто-подстановку. Это единственный способ
    // заполнить то, чего нет в наших справочниках.
    const manualValues = (a.values && typeof a.values === 'object'
      && !Array.isArray(a.values)) ? a.values : {};
    const mapping = Object.assign({},
      (a.mapping && typeof a.mapping === 'object') ? a.mapping : null,
      Object.keys(manualValues).length ? manualValues : null);

    const res = await formFiller.fillForm(bufRes.buffer, file.ext || path.extname(file.abs), {
      db,
      tenderId: tenderId || null,
      mapping: Object.keys(mapping).length ? mapping : null,
      // `auto: false` — РП просил «не подставляй сам», значит только mapping.
      auto: a.auto !== false,
      name: file.name,
      // Кто заполняет: его имя/телефон/почта идут в «Контактное лицо».
      // `__userId` подставляет executeTool из проверенного `user`, поэтому
      // модель не может назвать чужого сотрудника.
      actorId: Number(a.__userId) || 0
    });
    if (!res.ok) return 'не удалось: ' + res.error;

    const filename = filledName(file.name, res.kind, a.output_name);
    const target = String(a.attach_to || 'tender').toLowerCase() === 'pre_tender'
      ? 'pre_tender' : 'tender';

    // attach_to=pre_tender без самой заявки — отказ: файлу некуда лечь, а
    // «сохранить в никуда» и ответить «готово» было бы ложью.
    let entityId = tenderId;
    let entityKind = 'tender';
    if (target === 'pre_tender') {
      const preId = Number(a.pre_tender_id) || 0;
      if (!preId) {
        return 'не удалось: attach_to=pre_tender требует pre_tender_id — '
          + 'без него файл некуда положить';
      }
      entityKind = 'pre_tender';
      entityId = preId;
    }

    // ── Без тендера: файл в рабочую папку пользователя (05.12.2026) ─────
    // «Просто заполни мой файл» — обычный сценарий. Класть его в чужую или
    // несуществующую карточку нельзя, поэтому без объекта результат уходит
    // в `agent_files/<uid>/` и приходит в чат карточкой файла. Так РП
    // получает заполненный документ сразу, без привязки к тендеру.
    if (!entityId) {
      const af = require('./agent-files');
      const fsp = require('fs');
      const pth = require('path');
      const uid = Number(a.__userId) || 0;
      if (!uid) return 'не удалось: не определён пользователь — файл некуда сохранить';
      const base = await af.safePath(uid, filename, { allowRoot: false }).catch(() => null);
      if (!base || !base.ok) {
        return 'не удалось: имя файла отклонено — ' + String(base && base.error || '').slice(0, 120);
      }
      try {
        fsp.mkdirSync(pth.dirname(base.abs), { recursive: true });
        fsp.writeFileSync(base.abs, res.buffer);
      } catch (e) {
        return 'не удалось: файл не записан — ' + String(e.message || '').slice(0, 140);
      }
      const relPath = 'agent_files/' + uid + '/' + pth.basename(base.abs);
      const url = '/api/mimir-chat/file?path=' + encodeURIComponent('/' + relPath);
      return JSON.stringify({
        ok: true,
        file: filename,
        path: relPath,
        url,
        download_url: url,
        kind: res.kind,
        attached_to: 'agent_files',
        entity_id: null,
        standalone: true,
        filled: res.filled,
        skipped: res.skipped,
        integrity_ok: res.integrity_ok,
        fields: Array.isArray(res.applied) ? res.applied.slice(0, 40) : [],
        warnings: Array.isArray(res.warnings) ? res.warnings.slice(0, 12) : [],
        message: 'Форма заполнена без привязки к тендеру: ' + res.filled
          + ' пол., пропущено ' + res.skipped + '. Файл в чате.'
      });
    }

    const saved = await saveFilledForm(db, entityKind, entityId, {
      filename,
      buffer: res.buffer,
      mime: res.mime
    });
    if (!saved.ok) return 'не удалось: ' + saved.error;

    return JSON.stringify({
      ok: true,
      file: filename,
      url: saved.url,
      kind: res.kind,
      attached_to: entityKind,
      entity_id: entityId,
      filled: res.filled,
      skipped: res.skipped,
      integrity_ok: res.integrity_ok,
      fields: Array.isArray(res.applied) ? res.applied.slice(0, 40) : [],
      warnings: Array.isArray(res.warnings) ? res.warnings.slice(0, 12) : [],
      message: 'Форма заполнена: ' + res.filled + ' пол., пропущено ' + res.skipped
    });
  },

  /**
   * Приложить готовый файл (из uploads/) к карточке.
   * Тонкая обёртка над `attach_to_card`: тот уже умеет и в `documents`, и в
   * `manual_documents`, с дедупом по пути. Вторая реализация разошлась бы с ним.
   */
  async attach_filled_form(db, user, args) {
    const a = args || {};
    const raw = String(a.file_path || a.file_url || '').trim();
    if (!raw) return fail('NO_ARG', 'не удалось: нужен file_path внутри uploads/');
    const relIn = safeUploadRel(raw);
    if (!relIn) return 'не удалось: некорректный путь файла: ' + raw.slice(0, 120);

    // Путь обязан лежать в каталоге СВОЕЙ карточки — тот же класс дыры, что
    // закрыт в `resolveFormFile` (дефект Н4 аудита): без этой сверки файл
    // чужого тендера привязывался к своей карточке и читался статикой.
    const tid = Number(a.tender_id) || 0;
    const pid = Number(a.pre_tender_id) || 0;
    const allowedDirs = [];
    if (tid) allowedDirs.push('tender_docs/' + tid + '/', 'tenders/' + tid + '/');
    if (pid) allowedDirs.push('pre_tender_docs/' + pid + '/', 'pre_tenders/' + pid + '/');
    if (!allowedDirs.length) {
      return 'не удалось: нужен tender_id или pre_tender_id — иначе нельзя проверить, '
        + 'что файл из этой карточки';
    }
    const norm = relIn.replace(/\\/g, '/').toLowerCase();
    if (!allowedDirs.some((d) => norm.startsWith(d.toLowerCase()))) {
      return 'не удалось: файл «' + relIn.slice(0, 120) + '» лежит вне каталога этой карточки — '
        + 'приложить можно только её собственный файл';
    }

    // Корней два: UPLOAD_DIR и <repo>/uploads (см. uploadRoots). Файл ищем в
    // обоих — иначе форма, сохранённая `fill_form`, «не находилась» бы здесь.
    let found = null;
    for (const base of uploadRoots()) {
      const abs = path.resolve(base, relIn);
      const inside = path.relative(base, abs);
      if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) continue;
      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) { found = abs; break; }
      } catch (_) { /* пробуем следующий корень */ }
    }
    if (!found) {
      return 'не удалось: файла «' + relIn + '» нет на диске — сначала заполните форму';
    }
    const name = String(a.output_name || path.basename(found)).slice(0, 300);
    // Возврат напрямую: промежуточная переменная ничего не добавляет.
    return HANDLERS.attach_to_card(db, user, {
      tender_id: Number(a.tender_id) || null,
      pre_tender_id: Number(a.pre_tender_id) || null,
      file_name: name,
      file_url: 'uploads/' + relIn
    });
  },

  // ═════════════════════════════════════════════════════════════════════════
  // ФАЙЛЫ АГЕНТА — как в Cursor (этап 0л, 23.11.2026)
  // ═════════════════════════════════════════════════════════════════════════
  // Тонкие обёртки: вся логика и ВСЯ защита пути — в agent-file-tools.js и
  // agent-files.js. Здесь только передача uid из сессии пользователя.
  // Проверок пути тут нет намеренно: две реализации защиты расходятся, и
  // дыра появляется в слабейшей.

  async list_dir(db, user, args) {
    const files = require('./agent-file-tools');
    const uid = Number(user && user.id) || 0;
    if (!uid) return 'не удалось: не определён пользователь — рабочая папка недоступна';
    return files.listDir(uid, args);
  },

  async glob(db, user, args) {
    const files = require('./agent-file-tools');
    const uid = Number(user && user.id) || 0;
    if (!uid) return 'не удалось: не определён пользователь';
    return files.globFiles(uid, args);
  },

  async grep(db, user, args) {
    const files = require('./agent-file-tools');
    const uid = Number(user && user.id) || 0;
    if (!uid) return 'не удалось: не определён пользователь';
    return files.grepFiles(uid, args);
  },

  async read_agent_file(db, user, args) {
    const files = require('./agent-file-tools');
    const uid = Number(user && user.id) || 0;
    if (!uid) return 'не удалось: не определён пользователь';
    return files.readAgentFile(uid, args);
  },

  async write_agent_file(db, user, args) {
    const files = require('./agent-file-tools');
    const a = args || {};
    const uid = Number(user && user.id) || 0;
    if (!uid) return 'не удалось: не определён пользователь';

    const res = await files.writeAgentFile(uid, a);
    return attachChangedAgentFile(db, user, a, res);
  },

  async edit_agent_file(db, user, args) {
    const files = require('./agent-file-tools');
    const a = args || {};
    const uid = Number(user && user.id) || 0;
    if (!uid) return 'не удалось: не определён пользователь';

    // xlsx: после правки возвращаем актуальные значения (changed) — РП и модель
    // видят, что именно изменилось (27.12.2026).
    const res = await files.editAgentFile(uid, a);
    // ── Та же автопривязка, что у write_agent_file (01.12.2026) ──────────
    // Правка файла в песочнице сама по себе бесполезна: РП правку не увидит,
    // пока файл не окажется в карточке. Если объект известен из контекста —
    // обновляем привязанный файл сразу.
    return attachChangedAgentFile(db, user, a, res);
  },

  async delete_agent_file(db, user, args) {
    const files = require('./agent-file-tools');
    const uid = Number(user && user.id) || 0;
    if (!uid) return 'не удалось: не определён пользователь';
    return files.deleteAgentFile(uid, args);
  },

  async move_agent_file(db, user, args) {
    const files = require('./agent-file-tools');
    const uid = Number(user && user.id) || 0;
    if (!uid) return 'не удалось: не определён пользователь';
    return files.moveAgentFile(uid, args);
  },

  /**
   * Приложить файл агента к карточке — с проверкой прав на объект.
   *
   * Проверка обязательна: без неё PM мог бы положить свой файл в чужой
   * тендер (`attach_to_card` проверяет права сам, но полагаться на это
   * нельзя — здесь мы передаём `file_url`, который им не проверяется).
   */
  /**
   * Произвольный отчёт (этап 0н).
   *
   * Права: только полный доступ. Внутри — проверка `seesAllObjects`, а не
   * доверие промпту: если PM попросит «все тендеры», он получит отказ, а не
   * выборку по всей базе. Это граница, которую нельзя держать на промпте.
   */
  async make_report_any(db, user, args) {
    // ── Отчёты: полный и по своим объектам (01.12.2026, пункт 2 заказчика) ──
    // ДЕФЕКТ: инструмент отказывал ВСЕМ, кроме руководства. Оба активных
    // пользователя за месяц — РП (d.kartunov 58 прогонов, n.androsov 30),
    // и для них отчёт по собственной базе был закрыт.
    //
    // Правильно разделить две разные вещи, которые тут были слиты:
    //   • отчёт по ВСЕЙ базе (все тендеры, все заказчики) — руководству;
    //   • отчёт по СВОИМ объектам — это работа РП, чужих данных в нём нет.
    // Ограничение ставится на ВЫБОРКУ, а не на инструмент: pmScope уже
    // умеет фильтровать по области видимости (используется в query_data).
    const a = args || {};
    const fullAccess = seesAllObjects(user);
    if (!fullAccess && a.all_objects === true) {
      return 'нельзя: отчёт по всей базе доступен руководителю ТО, директорам, '
        + 'админу и бухгалтерии. Я могу собрать отчёт по ВАШИМ объектам — '
        + 'свои тендеры, работы, счета. Уберите all_objects или попросите руководителя.';
    }
    const reports = require('./report-any');

    // ── Фильтр выборки для РП (01.12.2026) ────────────────────────────────
    // Модель приносит строки сама (она их собрала через query_data). Для
    // роли без полного доступа проверяем КАЖДУЮ строку на принадлежность
    // пользователю и выкидываем чужие. Это не «доверяем промпту»: если
    // модель подмешает чужой тендер, он не попадёт в файл.
    //
    // Проверка дешёвая: собираем id из строк, одним запросом смотрим, какие
    // из них принадлежат пользователю (карточки канбана + pm_id/calculator).
    if (!fullAccess) {
      const scoped = await scopeReportRows(db, user, a.rows, a.columns);
      if (!scoped.ok) return 'не удалось: ' + scoped.error;
      if (scoped.removed) {
        a.rows = scoped.rows;
        a.rows_count = scoped.rows.length;
      }
      if (!scoped.rows.length) {
        return 'не найдено: в ваших объектах нет строк под этот отчёт. '
          + 'Отчёт по всей базе доступен руководителю ТО и директорам.';
      }
    }

    // Сначала план: РП должен увидеть структуру до создания файла.
    const planned = reports.planReport(a);
    if (!planned.ok) return 'не удалось: ' + planned.error;

    const res = await reports.buildReport(Number(user && user.id) || 0, a);
    if (!res.ok) return 'не удалось: ' + res.error;

    // ── Автопривязка (01.12.2026, этап 20б) ───────────────────────────────
    // ДЕФЕКТ по логам: отчёт собирался в песочницу `agent_files/`, а в
    // ответе стояла инструкция самому себе «приложить к карточке:
    // attach_agent_file(...)». Второй вызов в чате не происходил — модель
    // считала работу законченной, РП файла не видел. За 7 дней так
    // потеряно 3 файла из 3.
    //
    // Теперь: если объект известен из контекста — сохраняем в карточку
    // сразу. `attach_agent_file` остаётся для случая, когда объект
    // указывают вручную.
    let savedDoc = null;
    const ref = refOf(a);
    if (ref.tender_id || ref.pre_tender_id) {
      try {
        const fsx = require('fs');
        const buf = fsx.readFileSync(res.path);
        const card = {
          ok: true,
          entityKind: ref.tender_id ? 'tender' : 'pre_tender',
          entityId: ref.tender_id || ref.pre_tender_id,
          project: { subject: res.plan.title },
          customer: { name: '', inn: '', address: '' },
        };
        const mime = /\.xlsx$/i.test(res.path)
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
        savedDoc = await saveArtifact(db, card, {
          filename: path.basename(res.path), buffer: buf, mime, kind: 'mimir_report_any',
        });
      } catch (e) {
        // Не критично: файл уже собран, отдадим путь в песочнице.
        savedDoc = { ok: false, error: String(e && e.message).slice(0, 120) };
      }
    }

    const attached = !!(savedDoc && savedDoc.ok);
    // ── Файл в чат БЕЗ объекта (02.12.2026) ──────────────────────────────
    // ДЕФЕКТ: здесь стояло `url: attached ? savedDoc.url : null`. Без
    // карточки (отчёт по всем объектам) `attached` = false, url обнулялся —
    // и файл НЕ появлялся в ленте. РП читал «Файл готов. Укажите объект»,
    // хотя файл уже лежал в песочнице агента.
    //
    // Теперь адрес берём из ответа `buildReport` (роут agent-file) в любом
    // случае; привязка к карточке — отдельный, необязательный шаг.
    const directUrl = String(res.url || '').trim()
      || ('/api/mimir-chat/agent-file?name=' + encodeURIComponent(res.path));
    return JSON.stringify({
      ok: true,
      path: res.path,
      file: path.basename(res.path),
      url: directUrl,
      download_url: String(res.download_url || '').trim() || directUrl,
      download_name: path.basename(res.path),
      // Превью — только когда файл реально приложен к карточке: у песочницы
      // нет PDF-сиблинга, браузер всё равно не покажет xlsx.
      preview_url: attached ? (savedDoc.preview_url || null) : null,
      mime: /\.xlsx$/i.test(res.path)
        ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: res.size,
      format: res.format,
      rows: res.rows,
      columns: res.columns,
      totals: res.totals,
      attached_to_card: attached,
      plan: {
        title: res.plan.title,
        columns: res.plan.columns.map((c) => c.label),
        rows_count: res.plan.rows_count,
        totals: res.plan.totals
      },
      message: res.message + (attached
        ? ' Файл приложен к карточке и отправлен в чат.'
        : ' Файл в чате — можно открыть или скачать.')
    });
  },

  // ═════════════════════════════════════════════════════════════════════════
  // ПАРИТЕТ С ДЕСКТОПОМ: правки ДВ, плана, МТР, сметы (этапы 1–3, 23.11.2026)
  // ═════════════════════════════════════════════════════════════════════════
  // Всё, что РП делает кнопками в модалках анализа и просчёта, агент должен
  // уметь тоже — иначе «паритет» это слово, а не факт. Каждый инструмент идёт
  // через ТОТ ЖЕ путь, что роут: `loadStage` → правка → `saveStage`, поэтому
  // версия этапа растёт так же и optimistic lock работает одинаково.

  /**
   * Добавить позицию в ведомость объёмов.
   *
   * `id` не запрашиваем у модели: она нумерует по-своему («1», «p1», «поз.1»)
   * и попадает мимо. Считаем следующий свободный `p<N>` сами — ровно так
   * нумерует интерфейс.
   */
  async add_position(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    const name = String(a.name || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    if (!name) return fail('NO_ARG', 'не удалось: нужно наименование позиции (name)');

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }

    const state = stageSvc.normalizeState(cur.state);
    const positions = Array.isArray(state.positions) ? state.positions : [];

    // Следующий свободный номер: p1, p2, … (дырки не заполняем — иначе
    // позиция «между» сбивает нумерацию, которую РП видит глазами).
    //
    // ── id бывают СОСТАВНЫЕ (найдено живым прогоном 23.11.2026) ──────────
    // В реальной ведомости id выглядят как `p1_pump`, `p2_avd`, `p1-2` —
    // номер плюс хвост. Старый `^p(\d+)(?:_|$)` не видел дефис: maxN
    // оставался 0, и новая позиция получала `p1` — ДУБЛЬ. Берём номер из
    // начала id, хвост игнорируем.
    let maxN = 0;
    for (const p of positions) {
      const m = /^p(\d+)/i.exec(String((p && p.id) || ''));
      if (m) maxN = Math.max(maxN, Number(m[1]));
    }
    const newId = 'p' + (maxN + 1);

    const pos = {
      id: newId,
      name,
      volume: a.volume != null ? Number(a.volume) : null,
      unit: a.unit ? String(a.unit) : '',
      category_code: a.category_code || null,
      method_code: a.method_code || null,
      tubes: a.tubes != null ? Number(a.tubes) : null,
      dn_mm: a.dn_mm != null ? Number(a.dn_mm) : null,
      length_m: a.length_m != null ? Number(a.length_m) : null,
      mh: a.mh != null ? Number(a.mh) : null,
      source: 'mimir',
      approved: false,
      problems: []
    };
    // Пустая позиция — это будущий «пробел»: объём не указан. Не выдумываем.
    if (pos.volume == null) pos.problems.push('объём не указан');
    if (!pos.unit) pos.problems.push('единица не указана');

    positions.push(pos);
    state.positions = positions;

    let saved;
    try {
      saved = await stageSvc.saveStage(db, uid, { stage: cur.stage, state });
    } catch (e) {
      return 'не удалось: позиция не сохранена — ' + (e && e.message ? e.message : 'ошибка');
    }

    const cardSync = await syncDraftFromStage(db, user, {
      tenderId: cur.tender_id, sessionUid: uid, state: saved.state
    });

    const totalMh = positions.reduce((s, p) => s + (Number(p && p.mh) || 0), 0);
    return JSON.stringify({
      ok: true,
      session_uid: uid,
      version: saved.version,
      card_synced: cardSync.synced,
      position: {
        id: newId, name, volume: pos.volume, unit: pos.unit, mh: pos.mh,
        problems: pos.problems
      },
      positions_count: positions.length,
      total_mh: Math.round(totalMh * 100) / 100,
      message: 'Позиция «' + name + '» добавлена как ' + newId
        + ' (всего позиций ' + positions.length + ')'
        + (pos.problems.length ? '. Незаполнено: ' + pos.problems.join(', ') : '')
        + (cardSync.synced ? ' · карточка: ' + cardSync.synced + ' поз.' : '')
        + (cardSync.error ? ' · карточка не синхронизирована: ' + cardSync.error : '')
    });
  },

  /**
   * Удалить позицию. Необратимо — поэтому в WRITE_TOOLS (подтверждение).
   */
  async delete_position(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    const pid = String(a.position_id == null ? '' : a.position_id).trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    if (!pid) return fail('NO_ARG', 'не удалось: нужен position_id');

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }

    const state = stageSvc.normalizeState(cur.state);
    const positions = Array.isArray(state.positions) ? state.positions : [];
    if (!positions.length) return 'не удалось: ведомость пуста — удалять нечего';

    // Резолвер общий с patch_position (`resolvePositionRef`): раньше здесь
    // лежала КОПИЯ, и правила разъехались — копия не понимала `p1-2`,
    // поэтому «удали позицию 4» попадало в p4 вместо p4-2.
    const target = resolvePositionRef(positions, pid);
    if (!target) {
      const list = positions.slice(0, 8).map((p) => p.id + ' — ' + String(p.name || '').slice(0, 40));
      return 'не удалось: позиции «' + pid + '» нет в ведомости. Есть: ' + list.join(', ')
        + (positions.length > 8 ? ' и ещё ' + (positions.length - 8) : '');
    }

    const removedName = String(target.name || '');
    state.positions = positions.filter((p) => String(p.id) !== String(target.id));

    let saved;
    try {
      saved = await stageSvc.saveStage(db, uid, { stage: cur.stage, state });
    } catch (e) {
      return 'не удалось: удаление не сохранено — ' + (e && e.message ? e.message : 'ошибка');
    }

    const cardSync = await syncDraftFromStage(db, user, {
      tenderId: cur.tender_id, sessionUid: uid, state: saved.state
    });

    const left = (saved.state && saved.state.positions) || [];
    return JSON.stringify({
      ok: true,
      session_uid: uid,
      version: saved.version,
      deleted: { id: target.id, name: removedName },
      positions_count: left.length,
      card_synced: cardSync.synced,
      message: 'Позиция «' + removedName + '» (' + target.id + ') удалена. Осталось ' + left.length
        + (cardSync.synced ? ' · карточка: ' + cardSync.synced + ' поз.' : '')
        + (cardSync.error ? ' · карточка не синхронизирована: ' + cardSync.error : '')
    });
  },

  /**
   * Массовое удаление позиций — одна карточка подтверждения на весь набор.
   *
   * ── Зачем (жалоба 07.12.2026) ──────────────────────────────────────────
   * РП сказал «удали все лишние, оставь только 23». Массового инструмента не
   * было, поэтому Мимир вызывал `delete_position` по одной. А чат исполняет
   * РОВНО ОДИН write-инструмент за ход (`mimir_chat_api.js`, `break` на
   * первом WRITE_TOOLS) и `/confirm` тоже применяет один. Итог: 20 карточек
   * подтверждения, 20 кругов, и на середине РП сдаётся — в ведомости
   * остаются те же дубли.
   *
   * Здесь всё делается одним `saveStage`: одна версия, один снимок отката,
   * одна карточка.
   *
   * Режимы взаимоисключающие, порядок проверки — от явного к неявному:
   *   `position_ids`      — что удалить;
   *   `keep_position_ids` — удалить всё, кроме перечисленного;
   *   `keep_first_n`      — оставить первые N, остальное удалить.
   */
  async delete_positions(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');

    const hasIds = Array.isArray(a.position_ids) && a.position_ids.length > 0;
    const hasKeep = Array.isArray(a.keep_position_ids) && a.keep_position_ids.length > 0;
    const keepN = Number(a.keep_first_n);
    const hasKeepN = Number.isFinite(keepN) && keepN > 0;
    const modes = [hasIds, hasKeep, hasKeepN].filter(Boolean).length;
    if (!modes) {
      return fail('NO_ARG', 'не удалось: задай что удалять — position_ids, '
        + 'keep_position_ids или keep_first_n');
    }
    if (modes > 1) {
      return fail('NO_ARG', 'не удалось: position_ids, keep_position_ids и keep_first_n '
        + 'взаимоисключающие — выбери один');
    }
    if (hasIds && a.position_ids.length > 200) {
      return 'не удалось: слишком много позиций за раз (' + a.position_ids.length + '), максимум 200';
    }

    const acc = await assertSessionWrite(db, user, uid);
    if (!acc.ok) {
      return acc.code === 404 ? 'не найдено: ' + acc.error : 'не удалось: нет доступа — ' + acc.error;
    }

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }

    const state = stageSvc.normalizeState(cur.state);
    const positions = Array.isArray(state.positions) ? state.positions : [];
    if (!positions.length) return 'не удалось: ведомость пуста — удалять нечего';

    // Кого сносим — набор id. Собираем через тот же резолвер, что у одиночного
    // удаления, чтобы «4» и «p4-2» значили одно и то же везде.
    const dropIds = new Set();
    const missed = [];
    const keptByList = new Set();

    if (hasIds) {
      for (const raw of a.position_ids) {
        const hit = resolvePositionRef(positions, raw);
        if (hit && hit.id) dropIds.add(String(hit.id));
        else missed.push(String(raw));
      }
    } else if (hasKeep) {
      for (const raw of a.keep_position_ids) {
        const hit = resolvePositionRef(positions, raw);
        if (hit && hit.id) keptByList.add(String(hit.id));
        else missed.push(String(raw));
      }
      for (const p of positions) {
        if (!keptByList.has(String(p.id))) dropIds.add(String(p.id));
      }
    } else {
      // keep_first_n: порядок в ведомости — тот, что видит РП.
      positions.forEach((p, i) => {
        if (i >= Math.round(keepN)) dropIds.add(String(p.id));
      });
    }

    if (!dropIds.size) {
      return 'не удалось: удалять нечего — ни одна позиция не попала под условие'
        + (missed.length ? '. Не найдены: ' + missed.slice(0, 8).join(', ') : '');
    }
    // Пустую ведомость не оставляем: это почти всегда ошибка условия, а не намерение.
    if (dropIds.size >= positions.length) {
      return 'не удалось: под удаление попали ВСЕ ' + positions.length + ' позиций. '
        + 'Если ведомость правда надо очистить — скажи прямо («очисти ведомость»), '
        + 'это отдельное действие. Проверь условие.';
    }

    const doomed = positions.filter((p) => dropIds.has(String(p.id)));
    const survivors = positions.filter((p) => !dropIds.has(String(p.id)));

    // dry_run: показываем план, ничего не пишем. Модель может сверить с РП.
    if (a.dry_run === true) {
      return JSON.stringify({
        ok: true, dry_run: true, session_uid: uid,
        would_delete: doomed.map((p) => ({ id: p.id, name: String(p.name || '').slice(0, 80) })),
        would_keep: survivors.length,
        missed: missed.slice(0, 10),
        message: 'Будет удалено ' + doomed.length + ', останется ' + survivors.length
      });
    }

    state.positions = survivors;

    let saved;
    try {
      saved = await stageSvc.saveStage(db, uid, { stage: cur.stage, state });
    } catch (e) {
      return 'не удалось: удаление не сохранено — ' + (e && e.message ? e.message : 'ошибка');
    }

    const cardSync = await syncDraftFromStage(db, user, {
      tenderId: cur.tender_id, sessionUid: uid, state: saved.state
    });

    const left = (saved.state && saved.state.positions) || [];
    return JSON.stringify({
      ok: true,
      session_uid: uid,
      version: saved.version,
      deleted_count: doomed.length,
      positions_count: left.length,
      card_synced: cardSync.synced,
      deleted: doomed.slice(0, 40).map((p) => ({ id: p.id, name: String(p.name || '').slice(0, 70) })),
      missed: missed.slice(0, 10),
      message: 'Удалено ' + doomed.length + ' поз., осталось ' + left.length
        + (missed.length ? '. Не найдены: ' + missed.slice(0, 5).join(', ') : '')
        + (cardSync.synced ? ' · карточка: ' + cardSync.synced + ' поз.' : '')
        + (cardSync.error ? ' · карточка не синхронизирована: ' + cardSync.error : '')
    });
  },

  /**
   * Полная замена ведомости новым списком — «перезапиши ДВ».
   *
   * ── Зачем (жалоба 07.12.2026) ──────────────────────────────────────────
   * РП дал спецификацию на 23 аппарата и попросил собрать ведомость заново.
   * Инструмента замены не было: оставалось удалять по одной и добавлять по
   * одной — а каждый такой вызов отдельная карточка подтверждения. На 40
   * строках это 60 карточек, то есть на практике невыполнимо.
   *
   * Здесь старый состав заменяется целиком за один `saveStage`.
   *
   * Режимы:
   *   `replace`        — старое уходит, приходит ровно присланное (по умолчанию);
   *   `merge_by_name`  — совпавшие по имени обновляются на месте (id и правки
   *                      РП сохраняются), новые добавляются, лишние остаются.
   *                      Для «добавь эти строки», а не «замени».
   */
  async set_positions(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    const incoming = Array.isArray(a.positions) ? a.positions : null;
    if (!incoming || !incoming.length) {
      return fail('NO_ARG', 'не удалось: нужен непустой массив positions [{name, volume, unit}]');
    }
    if (incoming.length > 200) {
      return 'не удалось: слишком много позиций за раз (' + incoming.length + '), максимум 200';
    }
    const mode = String(a.mode || 'replace').trim() === 'merge_by_name' ? 'merge_by_name' : 'replace';

    // Поля, которые переносим из присланной строки. Только они: остальное
    // достраивает `normalizeState` (id, категория, часы).
    const COPY = ['name', 'volume', 'unit', 'category_code', 'method_code', 'tubes',
      'dn_mm', 'length_m', 'mh', 'technology', 'tech_equip', 'fouling',
      'thickness_mm', 'density_t_m3', 'area_per_plate_m2', 'deposit_type',
      'period', 'period_start', 'period_end', 'visit_id', 'is_warranty',
      'rp_note', 'source_row_no'];

    const clean = [];
    for (const raw of incoming) {
      const r = raw && typeof raw === 'object' ? raw : null;
      const name = r ? String(r.name || '').replace(/\s+/g, ' ').trim() : '';
      if (!name) continue;
      const p = { name: name.slice(0, 300) };
      for (const k of COPY) {
        if (k === 'name') continue;
        if (r[k] !== undefined && r[k] !== null && r[k] !== '') p[k] = r[k];
      }
      // Объём числом: модель любит присылать «1 736» строкой.
      if (p.volume !== undefined) {
        const v = Number(String(p.volume).replace(/\s+/g, '').replace(',', '.'));
        if (Number.isFinite(v) && v > 0) p.volume = v;
        else delete p.volume;
      }
      clean.push(p);
    }
    if (!clean.length) {
      return 'не удалось: ни одна строка не годится — у каждой должно быть name';
    }

    const acc = await assertSessionWrite(db, user, uid);
    if (!acc.ok) {
      return acc.code === 404 ? 'не найдено: ' + acc.error : 'не удалось: нет доступа — ' + acc.error;
    }

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }

    const state = stageSvc.normalizeState(cur.state);
    const before = Array.isArray(state.positions) ? state.positions.slice() : [];

    let removed = 0;
    let updated = 0;
    let added = 0;

    // ── id обязателен (07.12.2026) ───────────────────────────────────────
    // `normalizeState` НЕ присваивает id: он лишь чистит поля. Без явной
    // выдачи id замена ведомости записала 41 позицию с `id: null`, и таблица
    // объёмов в карточке снова стала пустой — ровно тот дефект, который
    // чинили утром. Поэтому нумеруем здесь, до `saveStage`.
    //
    // Нумерация сквозная по итоговому списку: p1…pN. Для `merge_by_name`
    // существующие id сохраняются, новые получают следующий свободный.
    const usedIds = new Set(
      before.map((p) => String((p && p.id) || '').trim()).filter(Boolean)
    );
    /**
     * Выдать id всем строкам, у кого его нет.
     *
     * @param {Array} list — итоговый список
     * @param {boolean} keepExisting — оставить уже существующие id
     *   (`merge_by_name`), иначе перенумеровать сквозь p1…pN (`replace`)
     */
    const assignIds = (list, keepExisting) => {
      const taken = new Set(keepExisting ? usedIds : []);
      list.forEach((p, i) => {
        if (!p) return;
        const cur = String(p.id || '').trim();
        if (keepExisting && cur) { taken.add(cur); return; }
        let candidate = 'p' + (i + 1);
        if (taken.has(candidate)) {
          let n = 2;
          while (taken.has(candidate + '-' + n)) n += 1;
          candidate = candidate + '-' + n;
        }
        taken.add(candidate);
        p.id = candidate;
      });
    };

    if (mode === 'merge_by_name') {
      const byName = new Map();
      for (const p of before) {
        byName.set(String(p.name || '').replace(/\s+/g, ' ').trim().toLowerCase(), p);
      }
      for (const np of clean) {
        const key = np.name.toLowerCase();
        const hit = byName.get(key);
        if (hit) {
          Object.assign(hit, np, { id: hit.id });   // id и прочие поля РП сохраняем
          updated += 1;
        } else {
          before.push(np);
          added += 1;
        }
      }
      state.positions = before;
      assignIds(state.positions, true);      // id существующих не трогаем
    } else {
      removed = before.length;
      added = clean.length;
      state.positions = clean;
      assignIds(state.positions, false);     // сквозная нумерация p1…pN
    }

    // Смету и план заездов, посчитанные по СТАРОЙ ведомости, оставлять нельзя:
    // они ссылаются на исчезнувшие id. Снимаем — пусть РП пересчитает.
    if (mode === 'replace') {
      state.calc = null;
      state.plan = null;
      state.visit_plan = null;
      if (state.schedule && typeof state.schedule === 'object') {
        // Срок пересоберётся планом; прежние цифры уже неверны.
        delete state.schedule.days;
      }
    }

    if (a.dry_run === true) {
      return JSON.stringify({
        ok: true, dry_run: true, session_uid: uid, mode,
        before_count: before.length,
        after_count: state.positions.length,
        added, updated, removed,
        message: 'Режим ' + mode + ': было ' + before.length + ', станет '
          + state.positions.length + ' (добавить ' + added + ', обновить ' + updated
          + ', убрать ' + removed + ')'
      });
    }

    let saved;
    try {
      saved = await stageSvc.saveStage(db, uid, { stage: cur.stage, state });
    } catch (e) {
      return 'не удалось: ведомость не перезаписана — ' + (e && e.message ? e.message : 'ошибка');
    }

    const cardSync = await syncDraftFromStage(db, user, {
      tenderId: cur.tender_id, sessionUid: uid, state: saved.state
    });

    const after = (saved.state && saved.state.positions) || [];
    const totalMh = after.reduce((acc2, p) => acc2 + (Number(p.mh) || 0), 0);
    return JSON.stringify({
      ok: true,
      session_uid: uid,
      version: saved.version,
      mode,
      before_count: before.length,
      after_count: after.length,
      added, updated, removed,
      card_synced: cardSync.synced,
      total_mh: Math.round(totalMh * 100) / 100,
      ids: after.slice(0, 60).map((p) => p.id),
      message: 'Ведомость перезаписана (' + mode + '): было ' + before.length
        + ', стало ' + after.length + '. Сумма часов: ' + (Math.round(totalMh * 10) / 10)
        + (mode === 'replace' ? '. Смета и план сброшены — нужен пересчёт.' : '')
        + (cardSync.synced ? ' · карточка: ' + cardSync.synced + ' поз.' : '')
        + (cardSync.error ? ' · карточка не синхронизирована: ' + cardSync.error : '')
    });
  },

  /**
   * Закрыть пробел: ответом или пропуском.
   *
   * `resolveGap` / `waiveGap` — из stage-сервиса: та же логика, что у роута
   * `POST /stage/answer`, включая перенос пропущенного в риски.
   */
  async answer_gap(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    const gapId = String(a.gap_id == null ? '' : a.gap_id).trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    if (!gapId) return fail('NO_ARG', 'не удалось: нужен gap_id');

    const waive = a.waive === true;
    const answer = a.answer == null ? '' : String(a.answer).trim();
    if (!waive && !answer) {
      return 'не удалось: нужен ответ (answer) или явный пропуск (waive=true). '
        + 'Пустой ответ пробел не закрывает';
    }

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }

    const state = stageSvc.normalizeState(cur.state);
    const gaps = Array.isArray(state.gaps) ? state.gaps : [];
    const gap = gaps.find((g) => String(g && g.id) === gapId);
    if (!gap) {
      const list = gaps.slice(0, 8).map((g) => g.id + ' — ' + String(g.question || g.title || '').slice(0, 50));
      return 'не удалось: пробела «' + gapId + '» нет. '
        + (list.length ? 'Есть: ' + list.join('; ') : 'Пробелов в этой сессии нет');
    }

    const next = waive
      ? stageSvc.waiveGap(state, gapId)
      : stageSvc.resolveGap(state, gapId, { answer });

    let saved;
    try {
      saved = await stageSvc.saveStage(db, uid, { stage: cur.stage, state: next });
    } catch (e) {
      return 'не удалось: пробел не сохранён — ' + (e && e.message ? e.message : 'ошибка');
    }

    const rest = ((saved.state && saved.state.gaps) || [])
      .filter((g) => !g.resolved && !g.waived);
    return JSON.stringify({
      ok: true,
      session_uid: uid,
      version: saved.version,
      gap: { id: gapId, waived: waive },
      gaps_open: rest.length,
      blocking: rest.filter((g) => g && g.blocking).length,
      message: waive
        ? 'Пробел «' + String(gap.question || gapId).slice(0, 60) + '» пропущен — ушёл в риски'
        : 'Пробел закрыт ответом. Открытых пробелов: ' + rest.length
    });
  },

  /**
   * Правка строки МТР. Ключи переводим из русских: модель шлёт «количество».
   */
  async edit_mtr(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    const mtrId = String(a.mtr_id == null ? '' : a.mtr_id).trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    if (!mtrId) return fail('NO_ARG', 'не удалось: нужен mtr_id');
    const raw = (a.patch && typeof a.patch === 'object' && !Array.isArray(a.patch)) ? a.patch : null;
    if (!raw || !Object.keys(raw).length) return 'не удалось: patch пустой — нечего менять';

    // Русские ключи: без перевода поле молча теряется, а инструмент рапортует
    // «выполнено» — ровно класс дефекта, который ловили на patch_position.
    const ALIAS = {
      наименование: 'name', название: 'name', материал: 'name',
      количество: 'qty', кол: 'qty', объём: 'qty', объем: 'qty',
      цена: 'price', стоимость: 'price',
      единица: 'unit', ед: 'unit'
    };
    const patch = {};
    const unknown = [];
    for (const [k, v] of Object.entries(raw)) {
      const key = ALIAS[k] || k;
      if (['name', 'qty', 'price', 'unit'].indexOf(key) < 0) { unknown.push(k); continue; }
      patch[key] = v;
    }
    if (unknown.length) {
      return 'не удалось: неизвестные поля ' + unknown.join(', ')
        + '. Можно: name, qty, price, unit';
    }
    if (!Object.keys(patch).length) return 'не удалось: нечего менять';

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }

    const state = stageSvc.normalizeState(cur.state);
    // ── МТР живёт в нескольких местах (дефект 24.11.2026) ─────────────────
    // Раньше смотрели только `state.mtr` → `state.mtr_suggestions`. А просчёт
    // кладёт перечень в `asgard_smeta.mtr`, туда же, откуда он попадает в
    // смету и ТКП. Итог: `edit_mtr` отвечал «строки МТР нет», хотя строка
    // есть — то же «не вижу = баг», что и в `make_excel('mtr')`.
    // Единый резолвер перебирает все места (см. resolveSessionMtr).
    const mtrPick = resolveSessionMtr(state, state.calc || {}, cur.estimate_draft);
    const list = mtrPick.mtr;
    const idx = list.findIndex((m) => String((m && (m.id || m.key)) || '') === mtrId);
    if (idx < 0) {
      const shown = list.slice(0, 8).map((m) => (m.id || m.key) + ' — ' + String(m.name || '').slice(0, 40));
      return 'не удалось: строки МТР «' + mtrId + '» нет. '
        + (shown.length ? 'Есть: ' + shown.join('; ') : 'МТР в этой сессии пуст');
    }

    const row = list[idx];
    if (patch.name != null) row.name = String(patch.name);
    if (patch.unit != null) row.unit = String(patch.unit);
    if (patch.qty != null) {
      const n = Number(patch.qty);
      if (!Number.isFinite(n) || n < 0) return 'не удалось: количество должно быть числом ≥ 0';
      row.qty = n;
    }
    if (patch.price != null) {
      const n = Number(patch.price);
      if (!Number.isFinite(n) || n < 0) return 'не удалось: цена должна быть числом ≥ 0';
      row.price = n;
    }
    // Сумма строки: считаем сами, иначе в карточке останется старая.
    if (row.qty != null && row.price != null) {
      row.total = Math.round(Number(row.qty) * Number(row.price) * 100) / 100;
    }

    let saved;
    try {
      saved = await stageSvc.saveStage(db, uid, { stage: cur.stage, state });
    } catch (e) {
      return 'не удалось: МТР не сохранены — ' + (e && e.message ? e.message : 'ошибка');
    }

    return JSON.stringify({
      ok: true,
      session_uid: uid,
      version: saved.version,
      mtr: { id: mtrId, name: row.name || null, qty: row.qty != null ? row.qty : null,
        price: row.price != null ? row.price : null, unit: row.unit || null,
        total: row.total != null ? row.total : null },
      message: 'Строка МТР «' + String(row.name || mtrId).slice(0, 50) + '» обновлена'
    });
  },

  /**
   * Правка плана работ. `normalizeCalcPlan` пересчитывает сроки — та же
   * функция, что у роута `POST /stage/calc-plan`.
   */
  async edit_plan(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    const raw = (a.patch && typeof a.patch === 'object' && !Array.isArray(a.patch)) ? a.patch : null;
    if (!raw || !Object.keys(raw).length) return 'не удалось: patch пустой — нечего менять';

    const ALIAS = {
      бригады: 'max_crews', бригад: 'max_crews', людей: 'max_crews',
      срок: 'period_days', дни: 'period_days', дней: 'period_days',
      смены: 'shifts_per_day', смен: 'shifts_per_day',
      начало: 'date_window', окно: 'date_window', даты: 'date_window'
    };
    const allow = ['max_crews', 'period_days', 'shifts_per_day', 'date_window'];
    const patch = {};
    const unknown = [];
    for (const [k, v] of Object.entries(raw)) {
      const key = ALIAS[k] || k;
      if (allow.indexOf(key) < 0) { unknown.push(k); continue; }
      patch[key] = v;
    }
    if (unknown.length) {
      return 'не удалось: неизвестные поля ' + unknown.join(', ')
        + '. Можно: max_crews, period_days, shifts_per_day, date_window';
    }

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }

    const state = stageSvc.normalizeState(cur.state);
    const plan = Object.assign({}, state.calc_plan || state.plan || {});
    for (const k of allow) {
      if (patch[k] == null) continue;
      if (k === 'date_window') { plan.date_window = String(patch[k]); continue; }
      const n = Number(patch[k]);
      if (!Number.isFinite(n) || n < 0) {
        return 'не удалось: ' + k + ' должно быть числом ≥ 0';
      }
      if (k === 'max_crews' && n < 1) return 'не удалось: бригад должно быть минимум 1';
      plan[k] = Math.round(n);
    }
    state.calc_plan = plan;
    state.plan = plan;

    let saved;
    try {
      saved = await stageSvc.saveStage(db, uid, { stage: cur.stage, state });
    } catch (e) {
      return 'не удалось: план не сохранён — ' + (e && e.message ? e.message : 'ошибка');
    }

    const p = (saved.state && (saved.state.calc_plan || saved.state.plan)) || plan;
    return JSON.stringify({
      ok: true,
      session_uid: uid,
      version: saved.version,
      plan: {
        max_crews: p.max_crews != null ? p.max_crews : null,
        period_days: p.period_days != null ? p.period_days : null,
        shifts_per_day: p.shifts_per_day != null ? p.shifts_per_day : null,
        date_window: p.date_window || null
      },
      message: 'План обновлён: бригад ' + (p.max_crews != null ? p.max_crews : '—')
        + ', срок ' + (p.period_days != null ? p.period_days + ' дн.' : '—')
    });
  },

  /**
   * Финализация просчёта. Необратимо — в WRITE_TOOLS.
   */
  async finalize_calc(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');

    const stageSvc = require('./mimir-tender-stages');
    // ── Один гейт на все денежные операции (канон 04.12.2026) ─────────────
    // Раньше проверка блокирующих пробелов жила ТОЛЬКО здесь, а `run_calc`
    // её не имел: можно было посчитать смету по неполным объёмам, а падало
    // лишь на финализации. Теперь логика одна — в assertCalcStage.
    const gateFin = await assertCalcStage(db, uid);
    if (!gateFin.ok) return gateFin.message;

    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }

    const state = stageSvc.normalizeState(cur.state);
    // Финализировать без сметы нельзя: получится «закрыто», а цены нет.
    const smetaLoad = await loadSessionSmeta(db, uid);
    const smeta = smetaLoad.ok ? smetaLoad.smeta : null;
    const totals = smeta && smeta.totals ? smeta.totals : null;
    if (!totals || !Number(totals.price_no_vat)) {
      return 'не удалось: смета не собрана — фиксировать нечего. '
        + 'Сначала run_calc, потом finalize_calc';
    }

    state.finalized = true;
    state.finalized_at = new Date().toISOString();
    state.finalized_by = Number(user && user.id) || null;

    let saved;
    try {
      saved = await stageSvc.saveStage(db, uid, { stage: 'done', state });
    } catch (e) {
      return 'не удалось: финализация не сохранена — ' + (e && e.message ? e.message : 'ошибка');
    }

    return JSON.stringify({
      ok: true,
      session_uid: uid,
      version: saved.version,
      stage: 'done',
      price_no_vat: Number(totals.price_no_vat),
      price_with_vat: Number(totals.price_with_vat) || null,
      message: 'Просчёт финализирован: цена без НДС '
        + Number(totals.price_no_vat).toLocaleString('ru-RU') + ' ₽'
    });
  },

  /**
   * Правка строки сметы. Три действия: patch / add / delete.
   *
   * `row_index` — с 1, как нумерует интерфейс. Внутри массива — с 0.
   */
  async edit_estimate(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    const action = String(a.action || '').trim();
    if (['patch', 'add', 'delete'].indexOf(action) < 0) {
      return 'не удалось: action должен быть patch, add или delete';
    }

    const stageSvc = require('./mimir-tender-stages');
    // ── Деньги — только в просчёте (канон 04.12.2026) ─────────────────────
    // Правка строк сметы — тоже деньги: на открытом анализе сметы быть не
    // должно, а если черновик остался с прошлого прогона — править его
    // нельзя, иначе РП получит цену по незакрытому разбору.
    const gateEst = await assertCalcStage(db, uid);
    if (!gateEst.ok) return gateEst.message;

    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }

    const state = stageSvc.normalizeState(cur.state);
    const smetaLoad = await loadSessionSmeta(db, uid);
    const smeta = smetaLoad.ok ? smetaLoad.smeta : null;
    if (!smeta || !Array.isArray(smeta.rows)) {
      return fail('CONVERTER', 'не удалось: смета не собрана — править нечего. Сначала run_calc');
    }
    const rows = smeta.rows;

    const ALIAS = {
      наименование: 'name', название: 'name',
      количество: 'qty', кол: 'qty', объём: 'qty', объем: 'qty',
      цена: 'price', стоимость: 'price',
      единица: 'unit', ед: 'unit'
    };
    const raw = (a.patch && typeof a.patch === 'object' && !Array.isArray(a.patch)) ? a.patch : {};
    const patch = {};
    const unknown = [];
    for (const [k, v] of Object.entries(raw)) {
      const key = ALIAS[k] || k;
      if (['name', 'qty', 'price', 'unit'].indexOf(key) < 0) { unknown.push(k); continue; }
      patch[key] = v;
    }
    if (unknown.length) {
      return 'не удалось: неизвестные поля ' + unknown.join(', ')
        + '. Можно: name, qty, price, unit';
    }

    const idx = Number(a.row_index) - 1;
    if (action === 'patch' || action === 'delete') {
      if (!Number.isFinite(idx) || idx < 0 || idx >= rows.length) {
        return 'не удалось: строки ' + (a.row_index || '—') + ' нет в смете (всего '
          + rows.length + ' строк)';
      }
      // ── Не правим строку-РАЗДЕЛ (дефект 24.11.2026) ──────────────────
      // Смета `asgard_v1` состоит из разделов («A. Персонал», «B. Материалы»)
      // и позиций внутри них. У раздела нет ни количества, ни цены: правка
      // «цены» раздела обнуляла итог, и РП видел «0 ₽» при живой смете.
      // Говорим прямо и показываем, что это раздел.
      const target = rows[idx];
      const isSection = target && (target.is_section === true
        || (target.total == null && target.price == null && target.qty == null
          && /^[A-ZА-Я]\.\s/.test(String(target.name || ''))));
      if (isSection && action === 'delete') {
        return 'нельзя: строка ' + (idx + 1) + ' — раздел «'
          + String(target.name || '').slice(0, 40) + '», а не позиция. '
          + 'Удалять раздел значит убрать все его позиции — сделайте это в карточке просчёта';
      }
      if (isSection && action === 'patch') {
        return 'нельзя: строка ' + (idx + 1) + ' — раздел «'
          + String(target.name || '').slice(0, 40) + '». У раздела нет количества и цены. '
          + 'Правьте конкретную позицию внутри раздела — я покажу список через get_smeta';
      }
    }

    if (action === 'delete') {
      const gone = rows.splice(idx, 1)[0];
      smeta.rows = rows;
      // Итоги пересчитываем: удалили строку — сумма обязана измениться.
      recomputeSmetaTotals(smeta);
      const saved = await stageSvc.saveStage(db, uid, { stage: cur.stage, state });
      return JSON.stringify({
        ok: true, session_uid: uid, version: saved.version,
        deleted: { index: idx + 1, name: String((gone && gone.name) || '') },
        rows_count: rows.length,
        totals: smetaTotalsOut(smeta),
        message: 'Строка ' + (idx + 1) + ' удалена из сметы. Осталось ' + rows.length
      });
    }

    if (action === 'add') {
      if (!patch.name) return 'не удалось: для новой строки нужно наименование (name)';
      const row = {
        name: String(patch.name),
        unit: patch.unit != null ? String(patch.unit) : 'шт',
        qty: patch.qty != null ? Number(patch.qty) : 1,
        price: patch.price != null ? Number(patch.price) : 0,
        source: 'mimir'
      };
      row.total = Math.round(Number(row.qty) * Number(row.price) * 100) / 100;
      rows.push(row);
      smeta.rows = rows;
      recomputeSmetaTotals(smeta);
      const saved = await stageSvc.saveStage(db, uid, { stage: cur.stage, state });
      return JSON.stringify({
        ok: true, session_uid: uid, version: saved.version,
        added: { index: rows.length, name: row.name, qty: row.qty, price: row.price },
        rows_count: rows.length,
        totals: smetaTotalsOut(smeta),
        message: 'Строка «' + row.name.slice(0, 50) + '» добавлена в смету ('
          + rows.length + ' строк)'
      });
    }

    // patch
    const row = rows[idx];
    if (patch.name != null) row.name = String(patch.name);
    if (patch.unit != null) row.unit = String(patch.unit);
    if (patch.qty != null) {
      const n = Number(patch.qty);
      if (!Number.isFinite(n) || n < 0) return 'не удалось: количество должно быть числом ≥ 0';
      row.qty = n;
    }
    if (patch.price != null) {
      const n = Number(patch.price);
      if (!Number.isFinite(n) || n < 0) return 'не удалось: цена должна быть числом ≥ 0';
      row.price = n;
    }
    row.total = Math.round(Number(row.qty || 0) * Number(row.price || 0) * 100) / 100;
    smeta.rows = rows;
    recomputeSmetaTotals(smeta);

    const saved = await stageSvc.saveStage(db, uid, { stage: cur.stage, state });
    return JSON.stringify({
      ok: true, session_uid: uid, version: saved.version,
      row: { index: idx + 1, name: row.name || null, qty: row.qty, price: row.price, total: row.total },
      rows_count: rows.length,
      totals: smetaTotalsOut(smeta),
      message: 'Строка ' + (idx + 1) + ' обновлена'
    });
  },

  // ═════════════════════════════════════════════════════════════════════════
  // ЭТАП 2: средние возможности паритета (23.11.2026)
  // ═════════════════════════════════════════════════════════════════════════

  /** Удалить строку МТР: помечаем `removed_by_rp`, не вырезаем физически. */
  async remove_mtr(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    const mtrId = String(a.mtr_id == null ? '' : a.mtr_id).trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    if (!mtrId) return fail('NO_ARG', 'не удалось: нужен mtr_id');

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }
    const state = stageSvc.normalizeState(cur.state);
    // Тот же единый резолвер, что в edit_mtr: МТР могут лежать в
    // `asgard_smeta.mtr` (так пишет просчёт), а не только в `state.mtr`.
    const list = resolveSessionMtr(state, state.calc || {}, cur.estimate_draft).mtr;
    const row = list.find((m) => String((m && (m.id || m.key)) || '') === mtrId);
    if (!row) {
      const shown = list.slice(0, 8).map((m) => (m.id || m.key) + ' — ' + String(m.name || '').slice(0, 40));
      return 'не удалось: строки МТР «' + mtrId + '» нет. '
        + (shown.length ? 'Есть: ' + shown.join('; ') : 'МТР пуст');
    }

    // ── Почему помечаем, а не удаляем ──────────────────────────────────
    // Физическое удаление теряет причину: через неделю никто не скажет, почему
    // материал исчез. `removed_by_rp` сохраняет историю и повторный просчёт
    // не вернёт строку обратно (она фильтруется при сборке сметы).
    row.removed_by_rp = true;
    row.removed_at = new Date().toISOString();

    let saved;
    try {
      saved = await stageSvc.saveStage(db, uid, { stage: cur.stage, state });
    } catch (e) {
      return 'не удалось: не сохранено — ' + (e && e.message ? e.message : 'ошибка');
    }
    return JSON.stringify({
      ok: true, session_uid: uid, version: saved.version,
      removed: { id: mtrId, name: row.name || null },
      message: 'Материал «' + String(row.name || mtrId).slice(0, 50)
        + '» убран из МТР (помечен как убранный РП)'
    });
  },

  /**
   * Что РЕАЛЬНО лежит в карточке — самопроверка после записи.
   *
   * ── Зачем отдельный инструмент (требование 04.12.2026) ──────────────────
   * «Мимир не должен бездумно заполнять всё, он проверяет себя». Раньше
   * отчёт строился по ответу предыдущего вызова: инструмент сказал
   * «записал 44 позиции» — модель так и передавала. Если запись легла
   * частично (или не легла), РП узнавал об этом в карточке, а не в чате.
   *
   * Здесь числа читаются ИЗ БАЗЫ: state сессии, карточка чек-листа, смета.
   * Инструмент только читает — подтверждения не требует.
   */
  async verify_card_write(db, user, args) {
    const a = args || {};
    let uid = String(a.session_uid || '').trim();
    const tenderArg = Number(a.tender_id) || 0;

    // ── Тендер без сессии — это норма, а не ошибка (дефект 05.12.2026) ────
    // На проде проверка падала с «по тендеру нет сессии просчёта», хотя
    // чек-лист карточки по тендеру ПРОВЕРИТЬ МОЖНО: он живёт в
    // `tender_analysis_checklists`, а не в сессии. РП, который только
    // заполнил карточку и ещё не начинал просчёт, получал ошибку вместо
    // ответа «поля заполнены вот так».
    //
    // Поэтому: есть сессия — проверяем полностью (позиции, МТР, бригада,
    // смета). Нет сессии, но есть tender_id — проверяем чек-лист и честно
    // говорим, что сессии ещё нет.
    if (!uid && !tenderArg) {
      return fail('NO_ARG', 'не удалось: нужен session_uid или tender_id');
    }

    // Сессию можно не знать: РП назвал тендер — берём свою сессию по нему.
    if (!uid) {
      const found = await sessionForArgs(db, { tender_id: tenderArg }, user);
      if (found.ok) {
        uid = String(found.sess.session_uid);
      } else if (tenderArg) {
        // Нет сессии — отдаём то, что есть по тендеру.
        return await verifyTenderOnly(db, user, tenderArg);
      } else {
        return found.notFound ? 'не найдено: ' + found.error : 'не удалось: ' + found.error;
      }
    }

    const acc = await assertSessionWrite(db, user, uid);
    if (!acc.ok) {
      return acc.code === 404 ? 'не найдено: ' + acc.error : 'не удалось: нет доступа — ' + acc.error;
    }

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }
    const stage = String(cur.stage || '');
    const state = stageSvc.normalizeState(cur.state);

    const positions = Array.isArray(state.positions) ? state.positions : [];
    const noMethod = positions.filter((p) => !String((p && p.method_code) || '').trim()).length;
    const noVolume = positions.filter((p) => !(Number(p && p.volume) > 0)).length;
    const noHours = positions.filter((p) => !(Number(p && p.mh) > 0)).length;

    // МТР считаем по тому же резолверу, что edit_mtr/remove_mtr: строки
    // могут лежать и в `state.mtr`, и в смете.
    let mtrAll = [];
    try {
      const resolved = resolveSessionMtr(state, state.calc || {}, cur.estimate_draft);
      mtrAll = Array.isArray(resolved.mtr) ? resolved.mtr : [];
    } catch (_) { mtrAll = []; }
    const mtrAlive = mtrAll.filter((m) => !(m && m.removed_by_rp));
    const mtrNoPrice = mtrAlive.filter((m) => !(Number(m && m.price) > 0)).length;

    const crew = (state.crew && typeof state.crew === 'object') ? state.crew : {};
    const crewRoles = Array.isArray(crew.roles) ? crew.roles.length : 0;
    const visits = (state.visit_plan && Array.isArray(state.visit_plan.visits))
      ? state.visit_plan.visits.length : 0;

    // Чек-лист карточки: числа из таблицы, а не из состояния сессии.
    const tenderId = Number(cur.tender_id) || 0;
    let checklist = { filled: 0, pending_call: 0, template: 0 };
    if (tenderId) {
      try {
        const card = await db.query(
          'SELECT answers FROM tender_analysis_checklists WHERE tender_id = $1', [tenderId]);
        const ans = (card.rows[0] && card.rows[0].answers) || {};
        const keys = Object.keys(ans);
        checklist.filled = keys.length;
        checklist.pending_call = keys.filter((k) => ans[k] && ans[k].pending_call).length;
        const tpl = require('./analysis-checklist');
        const template = await tpl.getTemplate(db);
        checklist.template = Array.isArray(template) ? template.length : 0;
      } catch (_) { /* карточки нет — оставляем нули, это честно */ }
    }

    // ── Факт закрытия анализа из карточки (16.12.2026) ──────────────────
    // Этап сессии «done» — не то же самое, что закрытый анализ в карточке:
    // 16.12 Мимир отчитался «карточка закрыта», а analysis_finalized_at был
    // пуст, потому что PUT ушёл без finalize. Теперь verify_card_write
    // показывает оба факта: этап сессии и запись в tender_rp_reviews.
    let analysisFacts = { analysis_finalized_at: null, decision: null, reject_reason: '', reject_preset: '' };
    let analysisClosedDb = false;
    if (tenderId) {
      try {
        const rv = await db.query(
          `SELECT decision, analysis_finalized_at, report_json
             FROM tender_rp_reviews WHERE tender_id = $1
            ORDER BY id DESC LIMIT 1`, [tenderId]);
        const row = rv.rows[0];
        if (row) {
          let rj = row.report_json || {};
          if (typeof rj === 'string') { try { rj = JSON.parse(rj); } catch (_) { rj = {}; } }
          const snap = rj.analysis_snapshot || {};
          analysisFacts = {
            analysis_finalized_at: row.analysis_finalized_at || null,
            decision: row.decision || null,
            reject_reason: String(snap.reject_reason || rj.reject_reason || ''),
            reject_preset: String(snap.reject_preset || rj.reject_preset || '')
          };
          analysisClosedDb = !!row.analysis_finalized_at;
        }
      } catch (_) { /* таблицы/строки нет — поле остаётся пустым */ }
    }

    // Смета: есть ли посчитанные позиции.
    let calcPositions = 0;
    try {
      const smetaLoad = await loadSessionSmeta(db, uid);
      const smeta = smetaLoad.ok ? smetaLoad.smeta : null;
      calcPositions = smeta && smeta.totals ? 1 : 0;
    } catch (_) { calcPositions = 0; }

    const analysisClosed = analysisClosedDb || stageSvc.isCalcStage(stage);
    const warnings = [];
    if (noMethod) warnings.push(noMethod + ' позиц. без метода — норма не подставится');
    if (noVolume) warnings.push(noVolume + ' позиц. без объёма');
    if (!analysisClosedDb && analysisClosed) {
      warnings.push('этап сессии «' + (stageSvc.STAGE_LABELS[stage] || stage)
        + '», но analysis_finalized_at в карточке пуст — анализ НЕ закрыт');
    }
    if (noHours) warnings.push(noHours + ' позиц. без часов');
    if (mtrNoPrice) warnings.push(mtrNoPrice + ' строк МТР без цены');
    if (checklist.pending_call) warnings.push(checklist.pending_call + ' пунктов чек-листа ждут звонка заказчику');
    if (!analysisClosed) warnings.push('смета не собрана: анализ не закрыт (этап «'
      + (stageSvc.STAGE_LABELS[stage] || stage) + '»)');
    else if (!calcPositions) warnings.push('смета не собрана — вызови run_calc');
    if (!crewRoles) warnings.push('бригада не задана');
    if (!visits) warnings.push('заезды не заданы');

    return JSON.stringify({
      ok: true,
      session_uid: uid,
      tender_id: tenderId || null,
      stage,
      stage_label: stageSvc.STAGE_LABELS[stage] || stage,
      analysis_closed: analysisClosed,
      analysis: analysisFacts,
      positions: { total: positions.length, no_method: noMethod, no_volume: noVolume, no_hours: noHours },
      mtr: { total: mtrAlive.length, no_price: mtrNoPrice, removed: mtrAll.length - mtrAlive.length },
      crew: { roles: crewRoles, hours_net: crew.h_net != null ? crew.h_net : null },
      visits: { count: visits, mode: (state.visit_plan && state.visit_plan.mode) || null },
      checklist,
      smeta_ready: !!calcPositions,
      gaps: (Array.isArray(state.gaps) ? state.gaps : [])
        .filter((g) => g && !g.resolved && !g.waived).length,
      warnings,
      message: warnings.length
        ? 'В карточке есть расхождения: ' + warnings.join('; ')
        : 'Карточка заполнена согласованно: ' + positions.length + ' позиций, '
          + mtrAlive.length + ' строк МТР, бригада ' + crewRoles + ' рол.'
    });
  },

  /**
   * Изменить бригаду анализа.
   *
   * ── Почему через applyCrewPatch, а не своим кодом ────────────────────────
   * Тот же путь, что у модалки карточки: `applyCrewPatch` пересчитывает
   * превью (часы на объекте, число смен) и валидирует роли по справочнику.
   * Своя копия логики разошлась бы с карточкой — РП видел бы в чате одно,
   * в модалке другое.
   *
   * Роль с count=0 убирается из состава (естественное «убери мастера»).
   */
  async edit_crew(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');

    const acc = await assertSessionWrite(db, user, uid);
    if (!acc.ok) {
      return acc.code === 404 ? 'не найдено: ' + acc.error : 'не удалось: нет доступа — ' + acc.error;
    }

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }

    const patch = {};
    if (a.reset === true) patch.reset = true;
    if (Array.isArray(a.roles)) {
      // count=0 — это «убрать роль», а не ошибка: так РП и говорит.
      patch.roles = a.roles
        .filter((r) => r && (r.role_code || r.code))
        .map((r) => ({
          role_code: String(r.role_code || r.code).toLowerCase().trim(),
          count: Math.max(0, Math.round(Number(r.count) || 0)),
          shifts_per_day: r.shifts_per_day != null ? Number(r.shifts_per_day) : null
        }))
        .filter((r) => r.count > 0);
    }
    if (a.shifts_per_day != null) patch.shifts_per_day = Number(a.shifts_per_day);
    if (a.shift_hours != null) patch.shift_hours = Number(a.shift_hours);

    if (!Object.keys(patch).length) {
      return 'не удалось: нечего менять — передай roles, shifts_per_day, shift_hours или reset';
    }

    const mhState = Array.isArray(cur.state && cur.state.positions)
      ? cur.state.positions.reduce((s, p) => s + (Number(p && p.mh) > 0 ? Number(p.mh) : 0), 0)
      : 0;

    let applied;
    try {
      applied = stageSvc.applyCrewPatch(cur.state, patch, { mh: mhState });
    } catch (e) {
      return 'не удалось: ' + String(e.message || '').slice(0, 200);
    }

    let saved;
    try {
      // expectedVersion — защита от потери правки при параллельных вызовах
      // (N-5, 05.12.2026). Два одновременных `edit_crew` читали одно
      // состояние и писали целиком: побеждал последний, правка первого
      // исчезала молча, хотя оба ответили «ok». Теперь второй получит 409.
      saved = await stageSvc.saveStage(db, uid, {
        stage: cur.stage, state: applied.state, expectedVersion: cur.version
      });
    } catch (e) {
      return 'не удалось: бригада не сохранена — ' + String(e.message || '').slice(0, 160);
    }

    const crew = applied.state.crew || {};
    const roles = Array.isArray(crew.roles) ? crew.roles : [];
    const people = roles.reduce((s, r) => s + (Number(r.count) || 0), 0);
    return JSON.stringify({
      ok: true,
      session_uid: uid,
      version: saved.version,
      roles: roles.map((r) => ({ role_code: r.role_code, role: r.role, count: r.count })),
      people,
      hours_net: crew.h_net != null ? crew.h_net : null,
      source: crew.source || null,
      preview: applied.preview || null,
      message: 'Бригада обновлена: ' + roles.length + ' рол., ' + people + ' чел.'
    });
  },

  /**
   * Изменить график заездов.
   *
   * `applyVisitPatch` — тот же путь, что у модалки: нормализует даты
   * («01.03.2027» и «2027-03-01»), пересчитывает `trip_count` и режим.
   * Пустой `visits: []` — валидное значение: РП убрал все заезды.
   */
  async edit_visits(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');

    const acc = await assertSessionWrite(db, user, uid);
    if (!acc.ok) {
      return acc.code === 404 ? 'не найдено: ' + acc.error : 'не удалось: нет доступа — ' + acc.error;
    }

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }

    const patch = {};
    if (Array.isArray(a.visits)) patch.visits = a.visits;
    if (a.mode) patch.mode = String(a.mode);
    if (a.trip_count != null) patch.trip_count = Number(a.trip_count);
    if (!Object.keys(patch).length) {
      return 'не удалось: нечего менять — передай visits, mode или trip_count';
    }

    let applied;
    try {
      applied = stageSvc.applyVisitPatch(cur.state, patch);
    } catch (e) {
      return 'не удалось: ' + String(e.message || '').slice(0, 200);
    }

    let saved;
    try {
      // expectedVersion — тот же замок, что у бригады (N-5).
      saved = await stageSvc.saveStage(db, uid, {
        stage: cur.stage, state: applied.state, expectedVersion: cur.version
      });
    } catch (e) {
      return 'не удалось: заезды не сохранены — ' + String(e.message || '').slice(0, 160);
    }

    const plan = applied.state.visit_plan || {};
    const visits = Array.isArray(plan.visits) ? plan.visits : [];
    return JSON.stringify({
      ok: true,
      session_uid: uid,
      version: saved.version,
      mode: plan.mode || null,
      trips: Number(applied.state.trip_count) || 0,
      visits: visits.map((v) => ({ start: v.period_start || null, end: v.period_end || null })),
      message: 'Заезды обновлены: ' + visits.length + ' шт., режим '
        + (plan.mode === 'continuous' ? 'без перерыва' : 'выездами')
    });
  },

  /**
   * Поставить или поправить ответ в карточке анализа.
   *
   * `source: 'rp_manual'` — не косметика: `mergePrefill` в
   * `checklist-autofill` пропускает такие пункты, поэтому повторный разбор
   * не перетрёт ответ РП догадкой Мимира (дефект 30.11.2026).
   */
  async set_checklist_answer(db, user, args) {
    const a = args || {};
    const tenderId = Number(a.tender_id) || 0;
    const qid = String(a.question_id || '').trim();
    const text = String(a.answer == null ? '' : a.answer).trim();
    if (!tenderId) return fail('NO_ARG', 'не удалось: нужен tender_id');
    if (!qid) return fail('NO_ARG', 'не удалось: нужен question_id (q4, tech6, …)');
    if (!text) {
      return fail('NO_ARG', 'не удалось: пустой ответ — для снятия пункта есть clear_checklist_answer');
    }

    const acc = await assertObjectAccess(db, user, { tender_id: tenderId });
    if (!acc.ok) return 'не удалось: ' + (acc.error || 'нет доступа к тендеру');

    try {
      const cur = await db.query(
        'SELECT answers FROM tender_analysis_checklists WHERE tender_id = $1', [tenderId]);
      const answers = (cur.rows[0] && cur.rows[0].answers) || {};
      answers[qid] = {
        value: text.slice(0, 500),
        source: 'rp_manual',
        confidence: 'high',
        by: Number(user && user.id) || null,
        at: new Date().toISOString()
      };
      await db.query(
        `INSERT INTO tender_analysis_checklists (tender_id, answers, created_by_user_id, updated_at)
         VALUES ($1, $2::jsonb, $3, NOW())
         ON CONFLICT (tender_id) DO UPDATE
           SET answers = $2::jsonb,
               created_by_user_id = COALESCE(
                 tender_analysis_checklists.created_by_user_id, EXCLUDED.created_by_user_id),
               updated_at = NOW()`,
        [tenderId, JSON.stringify(answers), Number(user && user.id) || null]);
      return JSON.stringify({
        ok: true, tender_id: tenderId, question_id: qid, saved: true,
        filled_now: Object.keys(answers).length,
        message: 'Ответ на ' + qid + ' записан в карточку (ручной ответ РП, '
          + 'автозаполнение его не перетрёт)'
      });
    } catch (e) {
      return fail('DB_WRITE', 'не удалось: ответ не сохранён — '
        + String(e.message || '').slice(0, 160) + '. Скажи причину прямо, не выдавай за успех.');
    }
  },

  /**
   * Снять ответ из карточки анализа — пункт снова становится вопросом.
   * Ключ удаляется, а не заполняется пустой строкой: пустой `value` форма
   * показала бы как «ответ пустой», а не как «вопрос открыт».
   */
  async clear_checklist_answer(db, user, args) {
    const a = args || {};
    const tenderId = Number(a.tender_id) || 0;
    const qid = String(a.question_id || '').trim();
    if (!tenderId) return fail('NO_ARG', 'не удалось: нужен tender_id');
    if (!qid) return fail('NO_ARG', 'не удалось: нужен question_id');

    const acc = await assertObjectAccess(db, user, { tender_id: tenderId });
    if (!acc.ok) return 'не удалось: ' + (acc.error || 'нет доступа к тендеру');

    try {
      const cur = await db.query(
        'SELECT answers FROM tender_analysis_checklists WHERE tender_id = $1', [tenderId]);
      const answers = (cur.rows[0] && cur.rows[0].answers) || {};
      if (!answers[qid]) {
        return 'не найдено: пункта ' + qid + ' в карточке нет — снимать нечего';
      }
      const removed = answers[qid];
      delete answers[qid];
      await db.query(
        `UPDATE tender_analysis_checklists
            SET answers = $2::jsonb, updated_at = NOW()
          WHERE tender_id = $1`,
        [tenderId, JSON.stringify(answers)]);
      return JSON.stringify({
        ok: true, tender_id: tenderId, question_id: qid, removed: true,
        was: String((removed && removed.value) || '').slice(0, 120),
        filled_now: Object.keys(answers).length,
        message: 'Ответ на ' + qid + ' снят — пункт снова открытый вопрос'
      });
    } catch (e) {
      return fail('DB_WRITE', 'не удалось: ответ не снят — '
        + String(e.message || '').slice(0, 160));
    }
  },

  /**
   * Откатить последнюю запись Мимира в сессию.
   *
   * ── Почему снимки, а не версии БД ───────────────────────────────────────
   * `saveStage` хранит только ТЕКУЩЕЕ состояние: `stage_version` растёт, но
   * прежних значений в таблице нет. Поэтому перед каждой записью через
   * `withUndo` Мимир кладёт копию предыдущего `stage_state` в `state._undo`
   * (последние 5, с автором и временем). Это не история ради истории — это
   * ответ на «верни как было».
   *
   * `reset_stage` для этого не годится: он стирает позиции, пробелы и смету
   * целиком. Здесь возвращается ровно один шаг.
   */
  async undo_last(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');

    const acc = await assertSessionWrite(db, user, uid);
    if (!acc.ok) {
      return acc.code === 404 ? 'не найдено: ' + acc.error : 'не удалось: нет доступа — ' + acc.error;
    }

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }

    const state = stageSvc.normalizeState(cur.state);
    const stack = Array.isArray(state._undo) ? state._undo.slice() : [];
    if (!stack.length) {
      return 'не найдено: откатывать нечего — Мимир ещё не менял эту карточку '
        + 'или снимки уже израсходованы';
    }

    // Последний снимок — самое свежее предыдущее состояние.
    const last = stack.pop();
    const prev = (last && last.state && typeof last.state === 'object') ? last.state : null;
    if (!prev) {
      return 'не удалось: снимок повреждён — откат невозможен, поправь вручную';
    }

    // Восстанавливаем предыдущее состояние, но сохраняем оставшуюся историю:
    // без этого второй «верни как было» подряд не сработал бы.
    const restored = stageSvc.normalizeState(prev);
    restored._undo = stack;

    let saved;
    try {
      // ── Деньги откатом НЕ трогаем (NEW-7, 05.12.2026) ─────────────────
      // Была попытка восстанавливать `estimate_draft` из снимка. Она делала
      // хуже: снимок хранит состояние НА МОМЕНТ правки, а смету могут
      // посчитать позже. Боевой порядок — правка бригады на анализе →
      // закрытие анализа → run_calc (5 275 116 ₽) → «верни как было» —
      // и цена обнулялась до `null` из снимка. Откат честной правки бригады
      // не имеет права стирать расчёт на миллионы.
      //
      // Денежные правки (`run_calc`, `edit_finance`) пишут свой `estimate_draft`
      // отдельным путём и снимка не создают — значит откатывать их деньги
      // нечем и не нужно. Попытка «вернуть деньги» без денежной правки —
      // это ровно тот ложный успех, который разбирали весь день.
      saved = await stageSvc.saveStage(db, uid, {
        // Этап откатываем (N-4): `finalize_calc` переводит в `done`, и без
        // этого «верни как было» оставляло карточку закрытой.
        stage: (last && last.stage) ? String(last.stage) : cur.stage,
        state: restored,
        // Снимок при откате НЕ создаём: иначе «верни как было» снимал бы
        // свой же свежий снимок и ничего не менял.
        undo: false,
        // ── Откат не должен затирать параллельную правку РП (NEW-9) ──────
        // Без замка откат шёл поверх формы, которую РП сохранил секундой
        // раньше: его правка исчезала, а Мимир отвечал «Откатил». Отдаём
        // ту версию, которую читали, — конфликт будет честным 409.
        expectedVersion: cur.version
      });
    } catch (e) {
      // ── Отказ отката — не ошибка файла (NEW-10) ────────────────────────
      // Сообщение начиналось с «не удалось: …» и попадало в FILE_IO
      // (ловушка ищет «запис» в тексте), РП видел «проверь права на
      // uploads/» вместо «этап в снимке недостижим». Говорим про этап.
      if (Number(e && e.statusCode) === 409) {
        return 'нельзя: карточку изменили в другой вкладке — откат не применён, '
          + 'чтобы не потерять чужую правку. Обнови карточку и повтори';
      }
      return 'нельзя: откат не применён — ' + String(e.message || '').slice(0, 160);
    }

    const when = last && last.at ? String(last.at).slice(0, 19).replace('T', ' ') : '—';
    return JSON.stringify({
      ok: true,
      session_uid: uid,
      version: saved.version,
      restored_from: when,
      restored_by: last && last.by ? Number(last.by) : null,
      positions: Array.isArray(restored.positions) ? restored.positions.length : 0,
      left: stack.length,
      message: 'Откатил последнюю запись (состояние от ' + when + '). '
        + (stack.length ? 'Доступно ещё откатов: ' + stack.length : 'Более откатывать нечего')
    });
  },

  /**
   * Поля карточки анализа: что есть, что обязательно, что заполнено.
   *
   * ── Зачем (требование 04.12.2026) ──────────────────────────────────────
   * «Когда Мимир заполняет карточку, он должен видеть какие поля есть,
   * какие обязательные и какие нет... опираться на здравый смысл, а не
   * писать от балды».
   *
   * Раньше структуру полей модель угадывала: `required` в шаблоне был, но
   * в промпт не попадал. Мимир одинаково относился к обязательному q1 и к
   * необязательному свободному вопросу, заполняя всё подряд догадками.
   *
   * Здесь отдаём ТОЧНУЮ структуру из шаблона + фактическое состояние:
   *  - `required: true` — без ответа анализ не закрыть;
   *  - `required: false` — можно оставить пустым, спрашивать только по делу;
   *  - `filled` / `pending_call` — что уже есть и что ждёт звонка.
   *
   * Инструмент только читает.
   */
  /**
   * Карточка звонка с расшифровкой.
   *
   * ── Почему отдельный инструмент (решение 05.12.2026) ────────────────────
   * «Мимир должен видеть все… звонки, разговоры, абсолютно все».
   * `get_call_summary` читает только метаданные (`works`/`tenders`/номера) и
   * транскрипт НЕ отдаёт вовсе. На проде у 219 звонков есть `transcript`,
   * у части — `ai_summary`, `ai_sentiment`, `transcript_segments`. Всё это
   * было недостижимо.
   *
   * ── Осторожно с размером ────────────────────────────────────────────────
   * Транскрипт разговора — десятки тысяч символов. Отдаём его только при
   * запросе конкретного звонка (`id`), а в списке — длину и есть ли он.
   * Иначе один вопрос «покажи звонки» съедает контекст модели.
   */
  async get_call(db, user, args) {
    const a = args || {};
    const id = Number(a.id) || 0;
    const limit = Math.max(1, Math.min(50, Number(a.limit) || 10));

    // ── Конкретный звонок — с расшифровкой ───────────────────────────────
    if (id) {
      const r = await db.query(
        `SELECT id, caller_number, called_number, from_number, to_number, direction,
                started_at, duration_seconds, status, call_type,
                transcript, transcript_status, transcript_segments,
                ai_summary, ai_sentiment, ai_quality_score, ai_lead_data,
                recording_url, record_path, client_inn, note, tag
           FROM call_history WHERE id = $1`, [id]).catch((e) => ({ rows: [], err: e }));
      if (r.err) return 'не удалось: звонки не прочитаны — ' + String(r.err.message || '').slice(0, 120);
      const c = r.rows[0];
      if (!c) return 'не найдено: звонка #' + id + ' нет';

      const lines = [
        'Звонок #' + c.id,
        '  ' + (c.direction === 'out' ? 'исходящий' : 'входящий')
          + (c.from_number ? ' с ' + c.from_number : '')
          + (c.to_number ? ' на ' + c.to_number : ''),
        '  когда: ' + (c.started_at ? String(c.started_at).slice(0, 19).replace('T', ' ') : '—'),
        '  длительность: ' + (c.duration_seconds ? Math.round(Number(c.duration_seconds)) + ' с' : '—'),
        '  статус: ' + (c.status || '—') + (c.call_type ? ' · ' + c.call_type : '')
      ];
      if (c.ai_summary) lines.push('  резюме ИИ: ' + String(c.ai_summary).slice(0, 600));
      if (c.ai_sentiment) lines.push('  тональность: ' + String(c.ai_sentiment));
      if (c.note) lines.push('  заметка: ' + String(c.note).slice(0, 300));

      const tr = c.transcript ? String(c.transcript).trim() : '';
      if (tr) {
        lines.push('');
        lines.push('Расшифровка (' + tr.length + ' символов):');
        // Потолок на транскрипт: даже один длинный разговор не должен
        // вытеснить из контекста саму задачу.
        lines.push(tr.length > 12000 ? tr.slice(0, 12000) + '\n…(обрезано, всего ' + tr.length + ')' : tr);
      } else if (c.transcript_status) {
        lines.push('');
        lines.push('Расшифровки нет (статус: ' + c.transcript_status + ')');
      } else {
        lines.push('');
        lines.push('Расшифровки нет — звонок не распознавался');
      }

      const rec = c.record_path || c.recording_url;
      if (rec) {
        lines.push('');
        lines.push('Запись разговора — send_file(source=call, id=' + c.id + ')');
      }
      return clip(lines.join('\n'), 24000);
    }

    // ── Список ───────────────────────────────────────────────────────────
    const where = [];
    const params = [];
    if (a.phone) {
      const p = '%' + String(a.phone).replace(/\D/g, '') + '%';
      params.push(p);
      where.push("(regexp_replace(coalesce(from_number,''), '\\D', '', 'g') LIKE $" + params.length
        + " OR regexp_replace(coalesce(to_number,''), '\\D', '', 'g') LIKE $" + params.length + ')');
    }
    if (a.with_transcript === true) {
      where.push("transcript IS NOT NULL AND btrim(transcript) <> ''");
    }
    const r = await db.query(
      'SELECT id, from_number, to_number, started_at, duration_seconds, direction,'
      + " (transcript IS NOT NULL AND btrim(transcript) <> '') AS has_tr,"
      + ' length(coalesce(transcript, \'\')) AS tr_len, ai_summary'
      + ' FROM call_history '
      + (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '')
      + 'ORDER BY started_at DESC NULLS LAST LIMIT ' + limit, params
    ).catch((e) => ({ rows: [], err: e }));
    if (r.err) return 'не удалось: звонки не прочитаны — ' + String(r.err.message || '').slice(0, 120);
    if (!r.rows.length) return 'не найдено: звонков по этим условиям нет';

    const lines = r.rows.map((c) => '#' + c.id
      + ' ' + (c.started_at ? String(c.started_at).slice(0, 16).replace('T', ' ') : '—')
      + ' ' + (c.from_number || '?') + (c.direction === 'out' ? ' → ' : ' ← ') + (c.to_number || '?')
      + ' · ' + (c.duration_seconds ? Math.round(Number(c.duration_seconds)) + ' с' : '—')
      + (c.has_tr ? ' · расшифровка ' + Math.round(Number(c.tr_len) / 1000) + ' тыс.' : ' · без расшифровки')
      + (c.ai_summary ? ' · ' + String(c.ai_summary).slice(0, 60) : ''));

    return clip('Звонки (' + r.rows.length + '). Расшифровку конкретного — get_call(id=N):\n'
      + lines.join('\n'));
  },

  /**
   * Переписка внутри CRM.
   *
   * `chat_messages` на проде 39 003 записи в 257 чатах — раньше недостижимы.
   * Отдаём последние сообщения с автором и временем; поиск — по тексту.
   */
  async get_chat(db, user, args) {
    const a = args || {};
    const chatId = Number(a.chat_id) || 0;
    const limit = Math.max(1, Math.min(100, Number(a.limit) || 30));

    const where = [];
    const params = [];
    if (chatId) { params.push(chatId); where.push('m.chat_id = $' + params.length); }
    if (a.query) {
      params.push('%' + String(a.query).toLowerCase() + '%');
      where.push('lower(coalesce(m.text, m.body, m.content, \'\')) LIKE $' + params.length);
    }

    // Колонки чатов различались между версиями — читаем те, что есть.
    let textCol = 'text';
    try {
      const cols = await db.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name = 'chat_messages'
            AND column_name IN ('text','body','content','message')
          ORDER BY array_position(ARRAY['text','body','content','message'], column_name)`);
      if (cols.rows.length) textCol = cols.rows[0].column_name;
    } catch (_) { /* оставляем text */ }

    const r = await db.query(
      'SELECT m.id, m.chat_id, m.user_id, u.name AS author, m.created_at, '
      + 'm.' + textCol + ' AS body, m.attachments '
      + 'FROM chat_messages m LEFT JOIN users u ON u.id = m.user_id '
      + (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '')
      + 'ORDER BY m.id DESC LIMIT ' + limit, params
    ).catch((e) => ({ rows: [], err: e }));
    if (r.err) return 'не удалось: чаты не прочитаны — ' + String(r.err.message || '').slice(0, 120);
    if (!r.rows.length) return 'не найдено: сообщений по этим условиям нет';

    // Показываем в хронологическом порядке: читать переписку снизу вверх нельзя.
    const rows = r.rows.slice().reverse();
    const lines = rows.map((m) => '[' + (m.created_at ? String(m.created_at).slice(0, 16).replace('T', ' ') : '—')
      + '] ' + (m.author || ('польз. #' + m.user_id))
      + (m.chat_id ? ' (чат ' + m.chat_id + ')' : '') + ': '
      + String(m.body || '—').replace(/\s+/g, ' ').slice(0, 300));

    return clip('Переписка (' + rows.length + ' сообщений):\n' + lines.join('\n'));
  },

  /**
   * Почта: письма и вложения.
   *
   * `emails` 3052, `email_attachments` 606 — раньше Мимир видел только
   * исходящие письма, которые сам же и создавал (`send_letter`). Входящая
   * переписка была недоступна.
   */
  async get_email(db, user, args) {
    const a = args || {};
    const id = Number(a.id) || 0;
    const limit = Math.max(1, Math.min(50, Number(a.limit) || 20));

    if (id) {
      // ── Имена колонок сверены с живой схемой прода (05.12.2026) ────────
      // В `emails` нет `to_email`/`sent_at`: адресаты лежат массивом в
      // `to_emails`, а дата — в `email_date`. Первая версия падала с
      // DB_SCHEMA на любой попытке прочитать письмо.
      const r = await db.query(
        `SELECT id, subject, from_email, to_emails, email_date,
                body_text, body_html, direction, message_id, attachment_count
           FROM emails WHERE id = $1`, [id]).catch((e) => ({ rows: [], err: e }));
      if (r.err) return 'не удалось: письмо не прочитано — ' + String(r.err.message || '').slice(0, 120);
      const e = r.rows[0];
      if (!e) return 'не найдено: письма #' + id + ' нет';

      const att = await db.query(
        `SELECT id, filename, size FROM email_attachments WHERE email_id = $1
          ORDER BY id`, [id]).catch(() => ({ rows: [] }));

      // `to_emails` — массив адресов; показываем через запятую.
      const toList = Array.isArray(e.to_emails) ? e.to_emails.join(', ')
        : String(e.to_emails || '—');

      const lines = [
        'Письмо #' + e.id,
        '  тема: ' + String(e.subject || '—').slice(0, 200),
        '  от: ' + (e.from_email || '—') + ' · кому: ' + toList,
        '  дата: ' + String(e.email_date || '—').slice(0, 19).replace('T', ' '),
        '  направление: ' + (e.direction || '—')
      ];
      const body = String(e.body_text || '').trim();
      if (body) lines.push('', 'Текст:', body.slice(0, 8000));
      if (att.rows.length) {
        lines.push('', 'Вложения (' + att.rows.length + '):');
        att.rows.forEach((x) => lines.push('  #' + x.id + ' ' + (x.filename || 'файл')
          + ' (' + Math.max(1, Math.round(Number(x.size || 0) / 1024)) + ' КБ)'
          + ' — send_file(source=email_attachment, id=' + x.id + ')'));
      }
      return clip(lines.join('\n'), 16000);
    }

    const where = [];
    const params = [];
    if (a.query) {
      params.push('%' + String(a.query).toLowerCase() + '%');
      where.push('(lower(coalesce(subject, \'\')) LIKE $' + params.length
        + ' OR lower(coalesce(from_email, \'\')) LIKE $' + params.length
        + ' OR lower(array_to_string(to_emails, \' \')) LIKE $' + params.length + ')');
    }
    if (a.with_attachments === true) {
      where.push('EXISTS (SELECT 1 FROM email_attachments ea WHERE ea.email_id = emails.id)');
    }
    const r = await db.query(
      'SELECT e.id, e.subject, e.from_email, e.email_date, '
      + '(SELECT count(*) FROM email_attachments ea WHERE ea.email_id = e.id) AS att '
      + 'FROM emails e '
      + (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '')
      + 'ORDER BY e.email_date DESC NULLS LAST LIMIT ' + limit, params
    ).catch((e) => ({ rows: [], err: e }));
    if (r.err) return 'не удалось: письма не прочитаны — ' + String(r.err.message || '').slice(0, 120);
    if (!r.rows.length) return 'не найдено: писем по этим условиям нет';

    const lines = r.rows.map((e) => '#' + e.id
      + ' ' + (e.email_date ? String(e.email_date).slice(0, 10) : '—')
      + ' ' + (e.from_email || '—')
      + ' — ' + String(e.subject || 'без темы').slice(0, 80)
      + (Number(e.att) ? ' · вложений ' + Number(e.att) : ''));

    return clip('Письма (' + r.rows.length + '). Текст конкретного — get_email(id=N):\n'
      + lines.join('\n'));
  },

  /**
   * Платежи: сумма, статус, согласование, реквизиты, файлы.
   *
   * ── Почему отдельный инструмент (решение 05.12.2026) ────────────────────
   * В переписке Мимир нашёл платёж № 518 только через `query_data` —
   * произвольный SQL. Это работало, но: (а) модель должна знать имена полей
   * наизусть, (б) `pp_file_path` нигде не заявлен, поэтому про файл он
   * догадывался, (в) на вопрос «есть ли платёжка» отвечал по одному имени
   * файла, не проверяя диск.
   *
   * Здесь — одна точка правды: и суммы, и наличие обоих файлов, и прямое
   * указание, что файла нет. `without_pp=true` отвечает на живой вопрос
   * «где оплачено без платёжки» (на проде таких 162 из 164).
   */
  async get_payments(db, user, args) {
    const a = args || {};
    const id = Number(a.id) || 0;
    const limit = Math.max(1, Math.min(200, Number(a.limit) || 20));

    if (id) {
      // ── Имена колонок сверены с живой схемой прода (05.12.2026) ────────
      // Первая версия брала `supplier_inn` — такой колонки НЕТ, есть
      // `counterparty_inn`. Инструмент падал целиком с DB_SCHEMA, и РП
      // получал ошибку схемы вместо платежа. Перепутать легко: рядом есть
      // `supplier_name`/`supplier_id` для склада, а ИНН контрагента лежит
      // в `counterparty_inn`.
      const r = await db.query(
        `SELECT id, supplier_name, counterparty_inn, amount, status, payment_status,
                pp_number, pp_date, pp_file_path, pp_file_name,
                file_path, file_name, doc_registry_id,
                created_at, buh_acted_at, payment_comment, initiator_buh_note
           FROM payment_invoices WHERE id = $1`, [id]).catch((e) => ({ rows: [], err: e }));
      if (r.err) return 'не удалось: таблица платежей не прочитана — ' + String(r.err.message || '').slice(0, 120);
      const p = r.rows[0];
      if (!p) return 'не найдено: платежа #' + id + ' нет';

      const fs = require('fs');
      const has = (rel) => {
        if (!rel || !String(rel).trim()) return false;
        try {
          const safe = safeUploadPath(rel, { roots: ['uploads', 'agent_files'] });
          return safe.ok;
        } catch (_) { return false; }
      };
      const invoiceOnDisk = has(p.file_path);
      const ppOnDisk = has(p.pp_file_path);
      void fs;

      const lines = [
        'Платёж #' + p.id + (p.supplier_name ? ' — ' + p.supplier_name : ''),
        '  сумма: ' + (p.amount != null ? Number(p.amount).toFixed(2) + ' ₽' : 'не указана'),
        '  статус: ' + (p.status || '—') + (p.payment_status ? ' / ' + p.payment_status : ''),
        '  ПП: ' + (p.pp_number ? '№' + p.pp_number : 'номер не проставлен')
          + (p.pp_date ? ' от ' + String(p.pp_date).slice(0, 10) : ''),
        // ── Путь есть, файла нет — говорим прямо (разбор 05.12.2026) ─────
        // У двух оплаченных счетов (#359 ИНТЕРНЕТ РЕШЕНИЯ, #360 Удачный
        // Выбор) в базе прописан путь в `uploads/mail/…`, а самого файла на
        // диске нет. Раньше проверка смотрела только на непустое поле и
        // отвечала «скан есть» — то есть Мимир обещал файл, которого нет.
        '  скан счёта: ' + (!p.file_path
          ? 'не приложен'
          : (invoiceOnDisk ? 'есть (' + (p.file_name || 'файл') + ')'
            : 'БИТАЯ ССЫЛКА — в базе путь есть, файла на диске нет: '
              + String(p.file_path).slice(0, 120))),
        '  платёжка: ' + (!p.pp_file_path
          ? 'не приложена (файла в системе нет)'
          : (ppOnDisk ? 'есть (' + (p.pp_file_name || 'файл') + ')'
            : 'БИТАЯ ССЫЛКА — в базе путь есть, файла на диске нет')),
        '  оплачен: ' + (p.buh_acted_at ? String(p.buh_acted_at).slice(0, 10) : '—')
      ];
      if (p.payment_comment) lines.push('  комментарий: ' + String(p.payment_comment).slice(0, 200));
      if (p.initiator_buh_note) lines.push('  вопрос инициатора: ' + String(p.initiator_buh_note).slice(0, 200));
      if (invoiceOnDisk) lines.push('  файл счёта — send_file(source=payment_invoice, id=' + p.id + ', which=invoice)');
      if (ppOnDisk) lines.push('  файл платёжки — send_file(source=payment_invoice, id=' + p.id + ', which=pp)');
      return lines.join('\n');
    }

    const where = [];
    const params = [];
    if (a.supplier) {
      params.push('%' + String(a.supplier).toLowerCase() + '%');
      where.push('lower(coalesce(supplier_name, \'\')) LIKE $' + params.length);
    }
    if (a.status) {
      params.push(String(a.status));
      where.push('status = $' + params.length);
    }
    if (a.without_pp === true) {
      where.push("status = 'paid'");
      where.push("(pp_file_path IS NULL OR btrim(pp_file_path) = '')");
    }
    const sql = 'SELECT id, supplier_name, amount, status, pp_number, pp_file_path, file_path '
      + 'FROM payment_invoices '
      + (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '')
      + 'ORDER BY id DESC LIMIT ' + limit;
    const r = await db.query(sql, params).catch((e) => ({ rows: [], err: e }));
    if (r.err) return 'не удалось: платежи не прочитаны — ' + String(r.err.message || '').slice(0, 120);
    if (!r.rows.length) return 'не найдено: платежей по этим условиям нет';

    const lines = r.rows.map((p) => '#' + p.id
      + (p.supplier_name ? ' ' + String(p.supplier_name).slice(0, 40) : '')
      + ' — ' + (p.amount != null ? Number(p.amount).toFixed(2) + ' ₽' : 'сумма не указана')
      + ' · ' + (p.status || '—')
      + (p.pp_number ? ' · ПП №' + p.pp_number : '')
      + (p.file_path ? ' · счёт:файл' : ' · счёт:без файла')
      + (p.pp_file_path ? ' · ПП:файл' : ' · ПП:нет файла'));

    return clip('Платежи (' + r.rows.length + '):\n' + lines.join('\n')
      + (a.without_pp === true
        ? '\n\nЭто оплаченные счета БЕЗ файла платёжки. Файла в системе нет — запрашивать у бухгалтерии.'
        : ''));
  },

  /**
   * Касса: остатки у держателей и движения.
   *
   * ── Зачем (решение 05.12.2026) ──────────────────────────────────────────
   * «Для директоров и админов должен видеть как деньги в кассе, так и
   * выписки, согласования». Раньше про кассу у Мимира не было ничего:
   * `query_data` требовал знать имена таблиц и полей.
   *
   * Таблицы кассы определяются динамически по `information_schema`: набор
   * менялся между версиями, и жёсткий список сломался бы молча.
   */
  async get_cash(db, user, args) {
    const a = args || {};
    const limit = Math.max(1, Math.min(200, Number(a.limit) || 20));

    // Какие таблицы кассы реально есть.
    let tables = [];
    try {
      const r = await db.query(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name ILIKE '%cash%'
          ORDER BY table_name`);
      tables = r.rows.map((x) => x.table_name);
    } catch (e) {
      return 'не удалось: схема не прочитана — ' + String(e.message || '').slice(0, 120);
    }
    if (!tables.length) return 'не найдено: таблиц кассы в этой базе нет';

    const out = ['Таблицы кассы: ' + tables.join(', ')];
    for (const t of tables) {
      // Имя таблицы пришло из information_schema, а не от модели — но
      // подставляем только после проверки, что это буквы/подчёркивания.
      if (!/^[a-z_][a-z0-9_]*$/i.test(t)) continue;
      try {
        const cnt = await db.query('SELECT count(*) c FROM ' + t);
        const total = Number((cnt.rows[0] && cnt.rows[0].c) || 0);
        if (!total) { out.push('  ' + t + ': пусто'); continue; }
        const rows = await db.query('SELECT * FROM ' + t + ' LIMIT ' + limit);
        const cols = Object.keys(rows.rows[0] || {});
        // Показываем только читаемые поля: id, суммы, имена, даты.
        const keep = cols.filter((c) => /id$|amount|sum|rub|balance|name|date|at$|comment|note|status/i.test(c));
        const shown = rows.rows.slice(0, 10).map((row) => '    '
          + keep.slice(0, 8).map((c) => {
            const v = row[c];
            if (v == null) return c + '=—';
            if (v instanceof Date) return c + '=' + v.toISOString().slice(0, 10);
            const s = String(v);
            return c + '=' + (s.length > 40 ? s.slice(0, 40) + '…' : s);
          }).join(' '));
        out.push('  ' + t + ': записей ' + total);
        out.push(...shown);
      } catch (e) {
        out.push('  ' + t + ': не прочитано — ' + String(e.message || '').slice(0, 80));
      }
    }
    if (a.holder) {
      out.push('');
      out.push('Фильтр по держателю «' + a.holder + '» — уточните по строкам выше '
        + '(имена полей различаются между таблицами кассы)');
    }
    return clip(out.join('\n'));
  },

  /**
   * Что ждёт согласования.
   *
   * ── Зачем (решение 05.12.2026) ──────────────────────────────────────────
   * «Для директоров и админов… выписки, согласования». Сейчас на вопрос
   * «что висит на согласовании» Мимир мог ответить только через SQL, а
   * статусы заявок на оплату описаны в роуте, а не в промпте.
   */
  async get_approvals(db, user, args) {
    const a = args || {};
    const kind = String(a.kind || 'all').toLowerCase();
    const limit = Math.max(1, Math.min(100, Number(a.limit) || 20));
    const out = [];

    if (kind === 'payments' || kind === 'all') {
      try {
        const r = await db.query(
          `SELECT status, count(*) c FROM payment_invoices
            GROUP BY status ORDER BY c DESC`);
        out.push('Заявки на оплату по статусам:');
        r.rows.forEach((x) => out.push('  ' + (x.status || '—') + ': ' + Number(x.c)));
        const pend = await db.query(
          `SELECT id, supplier_name, amount, status
             FROM payment_invoices
            WHERE status NOT IN ('paid', 'rejected', 'draft')
            ORDER BY id DESC LIMIT ` + limit);
        if (pend.rows.length) {
          out.push('Ждут решения:');
          pend.rows.forEach((p) => out.push('  #' + p.id
            + (p.supplier_name ? ' ' + String(p.supplier_name).slice(0, 40) : '')
            + ' — ' + (p.amount != null ? Number(p.amount).toFixed(2) + ' ₽' : '—')
            + ' · ' + (p.status || '—')));
        }
      } catch (e) {
        out.push('Заявки на оплату: не прочитано — ' + String(e.message || '').slice(0, 80));
      }
    }

    if (kind === 'documents' || kind === 'all') {
      try {
        const r = await db.query(
          `SELECT count(*) c FROM doc_approval_grant`).catch(() => null);
        if (r) out.push('\nДоступы к документам: ' + Number(r.rows[0].c || 0) + ' записей');
      } catch (_) { /* таблицы нет */ }
      try {
        const r = await db.query(
          `SELECT count(*) c FROM approval_escalation`).catch(() => null);
        if (r) out.push('Эскалации: ' + Number(r.rows[0].c || 0));
      } catch (_) { /* таблицы нет */ }
    }

    if (kind === 'vacations' || kind === 'all') {
      try {
        const r = await db.query(
          `SELECT status, count(*) c FROM office_vacation_approvals
            GROUP BY status ORDER BY c DESC`).catch(() => null);
        if (r && r.rows.length) {
          out.push('\nОтпуска (согласование):');
          r.rows.forEach((x) => out.push('  ' + (x.status || '—') + ': ' + Number(x.c)));
        }
      } catch (_) { /* таблицы нет */ }
    }

    if (!out.length) return 'не найдено: данных о согласованиях нет';
    return clip(out.join('\n'));
  },

  /**
   * Что вообще есть на диске и в базе.
   *
   * ── Зачем (решение 05.12.2026) ──────────────────────────────────────────
   * Мимир отвечал «файла нет», потому что не знал о существовании диска:
   * в его картине мира были только `documents` (3668 записей). На проде
   * `uploads/` держит 8483 файла, включая 228 сканов счетов. Пока он не
   * видит перечня, любой вопрос «что у нас есть по X» решается догадкой.
   *
   * Инструмент только читает: обходит `uploads/` на один уровень и считает.
   */
  async list_files(db, user, args) {
    const a = args || {};
    const fs = require('fs');
    const pathMod = require('path');
    const uploadsAbs = pathMod.resolve(process.cwd(), 'uploads');
    const limit = Math.max(1, Math.min(200, Number(a.limit) || 30));
    const folder = String(a.folder || '').replace(/^\/+|\/+$/g, '').trim();

    // ── Конкретная папка ────────────────────────────────────────────────
    if (folder) {
      const safe = safeUploadPath('uploads/' + folder, { roots: ['uploads'] });
      // safeUploadPath требует файл; для папки проверяем сами.
      const dirAbs = pathMod.resolve(uploadsAbs, folder);
      if (dirAbs !== uploadsAbs && !dirAbs.startsWith(uploadsAbs + pathMod.sep)) {
        return 'нельзя: папка вне uploads/';
      }
      if (!fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) {
        return 'не найдено: папки «' + folder + '» нет в uploads/';
      }
      void safe;
      const names = fs.readdirSync(dirAbs).slice(0, limit);
      const lines = names.map((n) => {
        const full = pathMod.join(dirAbs, n);
        let size = 0;
        let isDir = false;
        try { const st = fs.statSync(full); size = st.size; isDir = st.isDirectory(); } catch (_) { /* пропуск */ }
        return '  ' + (isDir ? '[папка] ' : '') + n
          + (isDir ? '' : ' — ' + Math.max(1, Math.round(size / 1024)) + ' КБ');
      });
      const total = fs.readdirSync(dirAbs).length;
      return clip('uploads/' + folder + ' — файлов ' + total + ':'
        + (total > names.length ? ' (показаны первые ' + names.length + ')' : '')
        + '\n' + lines.join('\n'));
    }

    // ── Сводка по всем папкам ───────────────────────────────────────────
    const out = [];
    let subs = [];
    try { subs = fs.readdirSync(uploadsAbs, { withFileTypes: true }); } catch (e) {
      return 'не удалось прочитать uploads/: ' + String(e.message || '').slice(0, 120);
    }

    const rows = [];
    for (const d of subs) {
      if (!d.isDirectory()) continue;
      const dirAbs = pathMod.join(uploadsAbs, d.name);
      let count = 0;
      let bytes = 0;
      try {
        for (const f of fs.readdirSync(dirAbs, { withFileTypes: true })) {
          if (!f.isFile()) continue;
          count += 1;
          try { bytes += fs.statSync(pathMod.join(dirAbs, f.name)).size; } catch (_) { /* пропуск */ }
        }
      } catch (_) { continue; }
      if (count > 0) rows.push({ name: d.name, count, mb: Math.round(bytes / (1024 * 1024)) });
    }
    rows.sort((x, y) => y.count - x.count);
    out.push('Папки uploads/ (по числу файлов):');
    rows.slice(0, 25).forEach((r) => out.push('  ' + r.name + ' — ' + r.count + ' файлов, ' + r.mb + ' МБ'));
    const totalFiles = rows.reduce((s, r) => s + r.count, 0);
    out.push('Всего в папках: ' + totalFiles + ' файлов');

    // ── Сводка по источникам в базе ─────────────────────────────────────
    // Отдельные запросы, а не один мега-SELECT: `information_schema` и
    // таблицы могут отсутствовать на части баз (клон, dev), и тогда
    // одиночный SELECT валит всю сводку целиком. Каждый счётчик считается
    // независимо — отсутствие одной таблицы не прячет остальные.
    const counters = [
      ['счета', 'SELECT count(*) c FROM payment_invoices'],
      ['из них со сканом', "SELECT count(*) c FROM payment_invoices WHERE file_path IS NOT NULL AND btrim(file_path) <> ''"],
      ['оплачено', "SELECT count(*) c FROM payment_invoices WHERE status = 'paid'"],
      ['с платёжкой', "SELECT count(*) c FROM payment_invoices WHERE pp_file_path IS NOT NULL AND btrim(pp_file_path) <> ''"],
      ['документы тендеров', 'SELECT count(*) c FROM documents'],
      ['реестр', 'SELECT count(*) c FROM doc_registry'],
      ['вложения писем', 'SELECT count(*) c FROM email_attachments']
    ];
    const got = [];
    for (const [label, sql] of counters) {
      try {
        const r = await db.query(sql);
        got.push('  ' + label + ': ' + Number((r.rows[0] && r.rows[0].c) || 0));
      } catch (_) {
        got.push('  ' + label + ': нет таблицы в этой базе');
      }
    }
    out.push('');
    out.push('В базе:');
    out.push(...got);

    return clip(out.join('\n'));
  },

  /**
   * Отдать в чат существующий файл — счёт, платёжку, документ, вложение.
   *
   * ── Почему это отдельный инструмент (решение 05.12.2026) ────────────────
   * До этого Мимир умел отдавать только то, что создал сам (`write_agent_file`,
   * `make_excel`): `extractArtifacts` собирает вложения из ответа инструмента.
   * Существующий файл отдать было НЕЧЕМ. На прямой вопрос «пришли платёжку»
   * он отвечал «файла в системе нет» — хотя 228 сканов счетов лежат на диске
   * и 2 платёжки привязаны к платежам.
   *
   * ── Что делает ──────────────────────────────────────────────────────────
   * Находит файл по источнику и возвращает тот же JSON-контракт, что у
   * `write_agent_file` (`ok`, `file`, `path`, `size`, `url`, `mime`), поэтому
   * работающий конвейер артефактов отдаёт его карточкой в чат без правок
   * фронта.
   *
   * Источники: счёт/платёжка (`payment_invoices`), документ тендера
   * (`documents`), реестр (`doc_registry`), вложение письма
   * (`email_attachments`), запись звонка (`call_history`), прямой путь.
   */
  async send_file(db, user, args) {
    const a = args || {};
    const source = String(a.source || '').trim().toLowerCase();
    if (!source) {
      return fail('NO_ARG', 'не удалось: нужен source — payment_invoice, document, '
        + 'doc_registry, email_attachment, call, upload_path или agent_file');
    }

    const fs = require('fs');
    const pathMod = require('path');

    let pathRaw = null;
    let label = '';
    let whatChecked = '';

    // ── 1. Счёт или платёжка ─────────────────────────────────────────────
    if (source === 'payment_invoice') {
      const id = Number(a.payment_id || a.id) || 0;
      if (!id) return fail('NO_ARG', 'не удалось: нужен id (или payment_id) платежа');
      const r = await db.query(
        `SELECT id, pp_number, pp_date, pp_file_path, pp_file_name,
                file_path, file_name, supplier_name, amount
           FROM payment_invoices WHERE id = $1`, [id]).catch(() => ({ rows: [] }));
      const row = r.rows[0];
      if (!row) return 'не найдено: платежа #' + id + ' нет в базе';
      const which = String(a.which || '').toLowerCase();
      // Явный выбор либо сам: платёжка приоритетнее, её и просят чаще.
      const usePp = which === 'pp' || (!which && row.pp_file_path);
      pathRaw = usePp ? row.pp_file_path : row.file_path;
      label = usePp ? (row.pp_file_name || 'платёжное поручение') : (row.file_name || 'счёт');
      whatChecked = 'платёж #' + id
        + (row.pp_number ? ' (ПП №' + row.pp_number + ')' : '')
        + (row.supplier_name ? ', ' + row.supplier_name : '')
        + (row.amount != null ? ', ' + Number(row.amount).toFixed(2) + ' ₽' : '');
      if (!pathRaw) {
        return 'не найдено: у платежа #' + id + ' файл '
          + (usePp ? 'платёжного поручения' : 'счёта') + ' не приложен. '
          + 'Проверил оба поля (pp_file_path, file_path) — пусто. '
          + 'Файла в системе нет, запрашивай у бухгалтерии';
      }
    }

    // ── 2. Документ тендера ──────────────────────────────────────────────
    if (source === 'document') {
      const id = Number(a.id) || 0;
      if (!id) return fail('NO_ARG', 'не удалось: нужен id документа');
      const r = await db.query(
        `SELECT id, filename, original_name, file_path, storage_path, tender_id, work_id
           FROM documents WHERE id = $1`, [id]).catch(() => ({ rows: [] }));
      const row = r.rows[0];
      if (!row) return 'не найдено: документа #' + id + ' нет';
      pathRaw = row.file_path || row.storage_path;
      label = row.original_name || row.filename || ('документ #' + id);
      whatChecked = 'документ #' + id + (row.tender_id ? ', тендер #' + row.tender_id : '');
      if (!pathRaw) return 'не найдено: у документа #' + id + ' путь к файлу не заполнен';
    }

    // ── 3. Реестр документов ─────────────────────────────────────────────
    if (source === 'doc_registry') {
      const id = Number(a.id) || 0;
      if (!id) return fail('NO_ARG', 'не удалось: нужен id записи реестра');
      const r = await db.query(
        `SELECT id, doc_type, doc_number, attachments, original_path_url, counterparty_name
           FROM doc_registry WHERE id = $1`, [id]).catch(() => ({ rows: [] }));
      const row = r.rows[0];
      if (!row) return 'не найдено: записи реестра #' + id + ' нет';
      // attachments — jsonb-массив; берём первый элемент с путём.
      let first = null;
      try {
        const arr = typeof row.attachments === 'string'
          ? JSON.parse(row.attachments) : row.attachments;
        if (Array.isArray(arr) && arr.length) {
          first = arr[0] && (arr[0].path || arr[0].url || arr[0].file_path);
        }
      } catch (_) { first = null; }
      pathRaw = first || row.original_path_url;
      label = String(row.doc_type || 'документ') + ' #' + (row.doc_number || id);
      whatChecked = 'реестр #' + id
        + (row.counterparty_name ? ', ' + row.counterparty_name : '');
      if (!pathRaw) return 'не найдено: у записи реестра #' + id + ' вложений нет';
    }

    // ── 4. Вложение письма ───────────────────────────────────────────────
    if (source === 'email_attachment') {
      const id = Number(a.id) || 0;
      if (!id) return fail('NO_ARG', 'не удалось: нужен id вложения');
      const r = await db.query(
        `SELECT id, filename, stored_path, file_path, size, email_id
           FROM email_attachments WHERE id = $1`, [id]).catch(() => ({ rows: [] }));
      const row = r.rows[0];
      if (!row) return 'не найдено: вложения #' + id + ' нет';
      pathRaw = row.stored_path || row.file_path;
      label = row.filename || ('вложение #' + id);
      whatChecked = 'вложение #' + id + (row.email_id ? ', письмо #' + row.email_id : '');
      if (!pathRaw) return 'не найдено: у вложения #' + id + ' путь не заполнен';
    }

    // ── 5. Запись разговора ──────────────────────────────────────────────
    if (source === 'call') {
      const id = Number(a.id) || 0;
      if (!id) return fail('NO_ARG', 'не удалось: нужен id звонка');
      const r = await db.query(
        `SELECT id, caller_number, called_number, recording_url, record_path,
                started_at, duration_seconds
           FROM call_history WHERE id = $1`, [id]).catch(() => ({ rows: [] }));
      const row = r.rows[0];
      if (!row) return 'не найдено: звонка #' + id + ' нет';
      pathRaw = row.record_path || row.recording_url;
      label = 'запись разговора #' + id;
      whatChecked = 'звонок #' + id
        + (row.caller_number ? ', ' + row.caller_number : '')
        + (row.duration_seconds ? ', ' + Math.round(Number(row.duration_seconds)) + ' с' : '');
      if (!pathRaw) return 'не найдено: у звонка #' + id + ' записи нет';
    }

    // ── 6. Прямой путь ───────────────────────────────────────────────────
    if (source === 'shared_drive') {
      // ── Общая папка офиса (17.12.2026) ─────────────────────────────────
      // Все рабочие роли: читать, отдавать в чат, писать и править.
      const driveFs = require('./shared-drive-fs');
      if (!driveFs.canAccessRole(user && user.role)) {
        return 'нельзя: общая папка недоступна для роли ' + String((user && user.role) || 'без роли');
      }
      const p = String(a.path || a.name || '').trim();
      if (!p) return fail('NO_ARG', 'не удалось: нужен path — путь файла в общей папке. '
        + 'Найди файл: list_shared_drive(query="часть имени")');
      try {
        const safeDrive = await driveFs.resolveSafe(p);
        const stDrive = await fs.promises.stat(safeDrive.abs);
        if (!stDrive.isFile()) return 'нельзя: это папка, а не файл';
        return filePayload(safeDrive.abs, safeDrive.rel, pathMod.basename(safeDrive.abs), {
          url: '/api/shared-drive/download?path=' + encodeURIComponent(safeDrive.rel)
        });
      } catch (e) {
        return 'не найдено: ' + String((e && e.message) || 'файл не найден').slice(0, 160)
          + '. Найди файл: list_shared_drive(query="часть имени")';
      }
    }

    if (source === 'upload_path' || source === 'agent_file') {
      const p = String(a.path || a.name || '').trim();
      if (!p) return fail('NO_ARG', 'не удалось: нужен path');
      const roots = source === 'agent_file' ? ['agent_files'] : ['uploads', 'agent_files'];
      const safe = safeUploadPath(p, { roots });
      if (!safe.ok) return 'нельзя: ' + safe.error;
      // Права на файл (дефект 07.12.2026): иначе send_file отдавал наружу
      // чужие счета и документы по известному пути.
      const acc = await assertFilePathAccess(db, user, safe.rel || p);
      if (!acc.ok) return 'нельзя: ' + (acc.error || 'нет доступа к файлу');
      return filePayload(safe.abs, safe.rel, pathMod.basename(safe.abs));
    }

    // ── Общая выдача по найденному пути ──────────────────────────────────
    if (!pathRaw) return 'не найдено: путь к файлу не определён';
    const safe = safeUploadPath(pathRaw, { roots: ['uploads', 'agent_files'] });
    if (!safe.ok) {
      return 'не найдено: ' + safe.error + '. Проверено: ' + (whatChecked || source)
        + '. Файла на диске нет — в базе запись есть, самого документа нет';
    }
    // Права на файл по найденному пути (дефект 07.12.2026).
    const acc2 = await assertFilePathAccess(db, user, safe.rel || pathRaw);
    if (!acc2.ok) return 'нельзя: ' + (acc2.error || 'нет доступа к файлу');
    return filePayload(safe.abs, safe.rel, label);
  },

  /**
   * Поля карточки анализа: что есть, что обязательно, что заполнено.
   *
   * ── Зачем (требование 04.12.2026) ──────────────────────────────────────
   * «Когда Мимир заполняет карточку, он должен видеть какие поля есть,
   * какие обязательные и какие нет... опираться на здравый смысл, а не
   * писать от балды».
   *
   * Раньше структуру полей модель угадывала: `required` в шаблоне был, но
   * в промпт не попадал. Мимир одинаково относился к обязательному q1 и к
   * необязательному свободному вопросу, заполняя всё подряд догадками.
   *
   * Здесь отдаём ТОЧНУЮ структуру из шаблона + фактическое состояние:
   *  - `required: true` — без ответа анализ не закрыть;
   *  - `required: false` — можно оставить пустым, спрашивать только по делу;
   *  - `filled` / `pending_call` — что уже есть и что ждёт звонка.
   *
   * Инструмент только читает.
   */
  async card_fields(db, user, args) {
    const a = args || {};
    const tenderId = Number(a.tender_id) || 0;
    if (!tenderId) return fail('NO_ARG', 'не удалось: нужен tender_id');

    const acc = await assertObjectAccess(db, user, { tender_id: tenderId });
    if (!acc.ok) return 'не удалось: ' + (acc.error || 'нет доступа к тендеру');

    const tpl = require('./analysis-checklist');
    let template = [];
    try { template = await tpl.getTemplate(db); } catch (_) { template = []; }
    if (!Array.isArray(template)) template = [];

    let answers = {};
    try {
      const card = await db.query(
        'SELECT answers FROM tender_analysis_checklists WHERE tender_id = $1', [tenderId]);
      answers = (card.rows[0] && card.rows[0].answers) || {};
    } catch (_) { answers = {}; }

    const fields = template.map((it) => {
      const id = String(it.id || '');
      const got = answers[id];
      const val = got && typeof got === 'object' ? got.value : got;
      const pending = !!(got && typeof got === 'object' && got.pending_call);
      return {
        id,
        question: String(it.text || ''),
        kind: String(it.kind || 'question'),
        required: it.required !== false,
        filled: !!(val != null && String(val).trim()),
        pending_call: pending,
        value: val == null ? null : String(val).slice(0, 300),
        hint: it.hint ? String(it.hint).slice(0, 200) : null
      };
    });

    const req = fields.filter((f) => f.required);
    const opt = fields.filter((f) => !f.required);
    const reqEmpty = req.filter((f) => !f.filled && !f.pending_call);

    return JSON.stringify({
      ok: true,
      tender_id: tenderId,
      total: fields.length,
      required_total: req.length,
      required_empty: reqEmpty.length,
      optional_total: opt.length,
      fields,
      // ── Правило заполнения: одно на все поля, а не «залей всё» ──────────
      rule: 'Заполняй только то, что подтверждено документами или словами РП. '
        + 'Обязательное поле без данных — это ВОПРОС РП, а не повод выдумать значение. '
        + 'Необязательное (required:false) вообще не заполняй, если РП не просил '
        + 'и в документах этого нет. Числа, которых нет в документах, помечай как '
        + 'оценку (source: "оценка") и назови допущение.',
      message: reqEmpty.length
        ? 'Обязательных полей без ответа: ' + reqEmpty.length + ' из ' + req.length
          + ' — это первые вопросы РП: '
          + reqEmpty.slice(0, 5).map((f) => f.id + ' «' + f.question.slice(0, 40) + '»').join('; ')
        : 'Обязательные поля закрыты (' + req.length + '). Необязательных: '
          + opt.length + ' — заполняй только по делу'
    });
  },

  /**
   * Подобрать нормы для позиций без часов.
   * предлагает ЧЕРНОВИКИ — утверждает отдельный `apply_expert_norm`. Так РП
   * не получает молча подставленную норму из интернета.
   */
  async expert_norms(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    const limit = Math.max(1, Math.min(20, Number(a.limit) || 10));

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }
    const state = stageSvc.normalizeState(cur.state);
    const positions = Array.isArray(state.positions) ? state.positions : [];
    if (!positions.length) return 'не удалось: ведомость пуста — подбирать нормы не для чего';

    // Кандидаты: позиции, где часы не посчитаны или категория не определена.
    const need = positions.filter((p) => !(Number(p && p.mh) > 0) || !p.category_code);
    if (!need.length) {
      return 'Все позиции уже с нормами — подбирать нечего. '
        + 'Если часы выглядят неверно, правь конкретную позицию через patch_position.';
    }

    let workNorms;
    let expert;
    try {
      workNorms = require('./work-norms');
      expert = require('./expert-norms');
    } catch (e) {
      return 'не удалось: сервис норм недоступен — ' + String(e.message || '').slice(0, 120);
    }

    let catalog = [];
    try {
      // `loadCatalog` возвращает ОБЪЕКТ ({ categories, rates, globals }), а не
      // массив. Первый прогон на проде упал на `.find is not a function` —
      // ровно поэтому. Берём `rates`: именно там строки с нормами.
      const cat = await workNorms.loadCatalog(db);
      catalog = Array.isArray(cat) ? cat
        : (cat && Array.isArray(cat.rates) ? cat.rates : []);
    } catch (_) { catalog = []; }

    // Дальше — как роут: для каждого кандидата ищем совпадение в справочнике.
    // Веб-поиск и модель НЕ зовём: в тестах это лишние минуты и деньги, а
    // черновик всё равно утверждает РП. Если в справочнике пусто — честно
    // говорим, что автоматически подобрать нечего.
    const proposals = [];
    for (const p of need.slice(0, limit)) {
      const name = String(p.name || '').toLowerCase();
      const hit = (catalog || []).find((r) => {
        const code = String(r.category_code || '').toLowerCase();
        const title = String(r.title || r.name || '').toLowerCase();
        return (code && name.indexOf(code) >= 0) || (title && title.length > 3 && name.indexOf(title) >= 0);
      });
      proposals.push({
        position_id: p.id,
        position_name: String(p.name || '').slice(0, 60),
        found: !!hit,
        rate_id: hit ? hit.id : null,
        rate_code: hit ? (hit.code || null) : null,
        rate_unit: hit ? (hit.unit || null) : null,
        rate_value: hit ? (hit.rate_default != null ? Number(hit.rate_default) : null) : null
      });
    }

    const found = proposals.filter((x) => x.found);
    return JSON.stringify({
      ok: true,
      session_uid: uid,
      candidates: need.length,
      proposed: proposals.length,
      found: found.length,
      proposals,
      message: found.length
        ? 'Подобрано ' + found.length + ' из ' + proposals.length + ' позиций. '
          + 'Утвердить: apply_expert_norm(session_uid, rate_id)'
        : 'В справочнике норм совпадений нет (' + proposals.length + ' позиций проверено). '
          + 'Норму можно задать вручную через patch_position (mh) или добавить в справочник.'
    });
  },

  /** Утвердить экспертный черновик нормы — она пойдёт в расчёт. */
  async apply_expert_norm(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    const rateId = Number(a.rate_id) || 0;
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    if (!rateId) return fail('NO_ARG', 'не удалось: нужен rate_id из ответа expert_norms');

    // Проверяем, что норма существует и это именно ЧЕРНОВИК: утверждать
    // любую строку справочника по id — значит обходить процедуру.
    let row;
    try {
      row = (await db.query(
        `SELECT id, code, category_code, method_code, unit, rate_default, basis, is_active, status
           FROM work_norm_rates WHERE id = $1`, [rateId]
      )).rows[0];
    } catch (_) { row = null; }
    if (!row) return 'не удалось: нормы #' + rateId + ' нет в справочнике';

    try {
      await db.query(
        `UPDATE work_norm_rates
            SET status = 'expert_approved', updated_at = NOW()
          WHERE id = $1`, [rateId]);
    } catch (e) {
      return 'не удалось: норма не утверждена — ' + String(e.message || '').slice(0, 120);
    }

    return JSON.stringify({
      ok: true,
      session_uid: uid,
      rate: {
        id: Number(row.id), code: row.code || null,
        unit: row.unit || null,
        value: row.rate_default != null ? Number(row.rate_default) : null
      },
      message: 'Норма ' + (row.code || '#' + Number(row.id)) + ' утверждена — пойдёт в расчёт'
    });
  },

  /**
   * Запросить документы у ТО письмом.
   *
   * ── Ограничение отправки ─────────────────────────────────────────────
   * Письмо уходит РЕАЛЬНОМУ адресату из настроек. В тестах это опасно:
   * правило проекта — только `n.androsov@asgard-service.com`. Поэтому
   * адресата берём из настроек, но если передан `to` — используем его
   * (тест передаёт наш адрес).
   */
  async request_docs(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }
    const state = stageSvc.normalizeState(cur.state);
    const positions = Array.isArray(state.positions) ? state.positions : [];
    const gaps = Array.isArray(state.gaps) ? state.gaps.filter((g) => !g.resolved && !g.waived) : [];

    // Что просить: явный список от РП → иначе из пробелов → иначе «объёмы»,
    // если есть позиции без объёма.
    let items = Array.isArray(a.items) ? a.items.map((x) => String(x).trim()).filter(Boolean) : [];
    if (!items.length) {
      items = gaps.map((g) => String(g.question || g.title || g.id)).slice(0, 12);
    }
    if (!items.length) {
      const noVol = positions.filter((p) => !(Number(p.volume) > 0) && !p.is_labor_input);
      if (noVol.length) {
        items = ['Объёмы работ по позициям: ' + noVol.slice(0, 8)
          .map((p) => String(p.name || p.id).slice(0, 40)).join('; ')];
      }
    }
    if (!items.length) {
      return 'нечего запрашивать: в анализе нет открытых пробелов и у всех позиций есть объём. '
        + 'Укажите, что именно нужно (items), если запрос всё же нужен.';
    }

    // Адресат: явный `to` → настройка → копия CRM. Молча не угадываем.
    let to = String(a.to || '').trim();
    const mailer = require('./crm-mailer');
    if (!to) {
      try {
        const s = (await db.query(
          "SELECT value_json FROM settings WHERE key='to_requests_email' LIMIT 1")).rows[0];
        if (s && s.value_json) {
          let v = s.value_json;
          if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) {} }
          if (typeof v === 'string' && v.indexOf('@') > 0) to = v.trim();
        }
      } catch (_) { /* настройки может не быть */ }
    }
    if (!to) {
      try { to = (await mailer.getCrmCopyAddress(db)) || ''; } catch (_) { to = ''; }
    }
    if (!to) {
      return 'не удалось: некуда отправить — задайте адрес ТО в настройках '
        + '(settings.to_requests_email) или передайте to в запросе';
    }

    const subject = 'Запрос документов по разбору (сессия ' + uid.slice(0, 8) + ')';
    const body = 'Просим прислать:\n\n'
      + items.map((x, i) => (i + 1) + '. ' + x).join('\n')
      + (a.comment ? '\n\nКомментарий: ' + String(a.comment).slice(0, 500) : '')
      + '\n\n— ASGARD CRM';

    let sent = null;
    try {
      // Сигнатура: `sendCrmEmail(db, userId, mailOptions)`. Первый прогон
      // передал объект вторым аргументом — pg принял его за userId и упал
      // на «invalid input syntax for type integer».
      sent = await mailer.sendCrmEmail(db, Number(user && user.id) || null, {
        to, subject, text: body,
        fromName: 'ASGARD CRM'
      });
    } catch (e) {
      return 'не удалось: письмо не отправлено — ' + String(e.message || '').slice(0, 160);
    }

    // Факт запроса — в состояние: РП должен видеть, что документы запрошены.
    state.docs_requested_at = new Date().toISOString();
    state.docs_requested_to = to;
    state.docs_requested_items = items.slice(0, 20);
    try { await stageSvc.saveStage(db, uid, { stage: cur.stage, state }); } catch (_) {}

    return JSON.stringify({
      ok: true, session_uid: uid, to,
      items_count: items.length,
      message_id: (sent && (sent.messageId || sent.id)) || null,
      message: 'Запрос отправлен на ' + to + ' (' + items.length + ' пунктов)'
    });
  },

  /** Отменить идущий анализ — тот же путь, что `POST /stage/analyze-cancel`. */
  async cancel_analysis(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');

    const analyzeJob = require('./analyze-job');
    let res;
    try { res = await analyzeJob.cancelAnalyze(db, uid); } catch (e) {
      return 'не удалось: ' + String(e.message || '').slice(0, 160);
    }
    if (!res || res.ok === false) {
      return 'не удалось: ' + ((res && res.error) || 'анализ не отменён');
    }
    // `cancelled: false` — не ошибка: анализ уже закончился. Говорим прямо,
    // чтобы РП не искал «почему не сработало».
    return JSON.stringify({
      ok: true, session_uid: uid,
      cancelled: res.cancelled === true,
      job_status: res.job ? res.job.status : null,
      message: res.cancelled === true
        ? 'Анализ отменён'
        : 'Анализ уже не идёт — отменять нечего'
          + (res.job && res.job.status ? ' (статус: ' + res.job.status + ')' : '')
    });
  },

  /**
   * Сохранить результат в карточку.
   *
   * `analysis` / `calc` — файл отчёта кладём через генератор документов;
   * `comment` — заметка РП в состоянии сессии (без файла).
   */
  async save_to_card(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    const kind = String(a.kind || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    if (['analysis', 'calc', 'comment'].indexOf(kind) < 0) {
      return 'не удалось: kind должен быть analysis, calc или comment';
    }

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }
    const state = stageSvc.normalizeState(cur.state);

    if (kind === 'comment') {
      // `text` принимаем наравне с `comment`: и модель, и РП говорят
      // «запиши заметку …», и первый ключ в схеме — `text`.
      const text = String(a.comment || a.text || '').trim();
      if (!text) return 'не удалось: для заметки нужен текст (comment)';
      // Заметки — массив: одна заметка не должна затирать предыдущую.
      state.rp_notes = Array.isArray(state.rp_notes) ? state.rp_notes : [];
      state.rp_notes.push({
        text: text.slice(0, 2000),
        at: new Date().toISOString(),
        by: Number(user && user.id) || null,
        source: 'mimir'
      });
      try { await stageSvc.saveStage(db, uid, { stage: cur.stage, state }); } catch (e) {
        return 'не удалось: заметка не сохранена — ' + String(e.message || '').slice(0, 120);
      }
      return JSON.stringify({
        ok: true, session_uid: uid, kind: 'comment',
        notes_count: state.rp_notes.length,
        message: 'Заметка сохранена в карточку (всего заметок: ' + state.rp_notes.length + ')'
      });
    }

    // analysis / calc — нужен файл: берём готовый отчёт, если он есть в сессии.
    const smetaLoad = await loadSessionSmeta(db, uid);
    const smeta = smetaLoad.ok ? smetaLoad.smeta : null;
    if (kind === 'calc') {
      // ── Смета — только в просчёте (канон 04.12.2026) ────────────────────
      // `save_to_card(calc)` кладёт файл в карточку. На открытом анализе
      // этого делать нельзя: файл со сметой выглядит как согласованные
      // деньги, хотя разбор ещё не закрыт.
      const gateCalc = await assertCalcStage(db, uid);
      if (!gateCalc.ok) return gateCalc.message;
      if (!smeta) {
        return fail('CONVERTER', 'не удалось: смета не собрана — сохранять нечего. Сначала run_calc');
      }
    }
    if (kind === 'analysis' && !(Array.isArray(state.positions) && state.positions.length)) {
      return 'не удалось: разбор пуст — нет позиций. Сначала run_analysis';
    }

    const tenderId = Number(cur.tender_id) || Number(a.tender_id) || 0;
    if (!tenderId) {
      return fail('FILE_IO', 'не удалось: сессия не привязана к тендеру — файлу некуда лечь');
    }

    // ── ANALYSIS: РЕАЛЬНО пишем карточку чек-листа ───────────────────────
    // ── Дефект 04.12.2026 (жалоба Дениса, беседа 1254) ────────────────────
    // Раньше функция возвращала `ok:true` с текстом «данные готовы к
    // сохранению… используй make_excel». В БД не писала НИЧЕГО, а РП видел
    // «Выполнено действие «Сохранить в карточку»» и шёл искать карточку,
    // которой не было. Здесь заполняем `tender_analysis_checklists` тем же
    // путём, что старый контур анализа (`prefillChecklist`), и возвращаем
    // ФАКТИЧЕСКОЕ число заполненных полей.
    if (kind === 'analysis') {
      let filled = 0;
      let total = 0;
      let error = null;
      try {
        const { prefillChecklist } = require('./checklist-autofill');
        const tpl = require('./analysis-checklist');
        const template = await tpl.getTemplate(db);
        total = Array.isArray(template) ? template.length : 0;
        // Контекст для автозаполнения: позиции разбора + документы тендера.
        // Текст документов читаем из БД, а не из промпта: он нужен парсеру
        // для определения плановости и ограничений.
        let docsText = '';
        try {
          const docs = await db.query(
            `SELECT COALESCE(ocr_text, text, '') AS t FROM documents
              WHERE tender_id = $1 AND COALESCE(ocr_text, text, '') <> ''
              ORDER BY id DESC LIMIT 10`, [tenderId]);
          docsText = docs.rows.map((r) => String(r.t || '')).join('\n');
        } catch (_) { /* документов нет — работаем по позициям */ }

        const fill = await prefillChecklist(db, tenderId, {
          dv: { positions: state.positions, summary: state.summary || null },
          text: docsText,
          schedule: state.visit_plan || null,
          // Автор записи — тот, кто спрашивает. Привлечённый РП пишет
          // под своим именем, а не под дежурным (дефект 04.12.2026).
          authorId: Number(user && user.id) || null
        });
        filled = Number(fill && fill.filled) || 0;
      } catch (e) {
        error = String(e && e.message ? e.message : e).slice(0, 160);
      }

      // Сколько вопросов реально закрыто в карточке — читаем обратно, а не
      // верим счётчику: «записал 4» без проверки — это то же обещание.
      //
      // ── Заглушки ≠ заполнение (аудит Дениса 07.12.2026) ────────────────
      // Отчёт «13 из 19» включал ответы «уточняется у заказчика» с
      // pending_call. РП открыл карточку и увидел вопросы, а не ответы.
      // Считаем отдельно: реальные / ждут звонка.
      let inCard = 0;
      let realAnswers = 0;
      let pendingAnswers = 0;
      try {
        const chk = await db.query(
          'SELECT answers FROM tender_analysis_checklists WHERE tender_id = $1', [tenderId]);
        const ans = (chk.rows[0] && chk.rows[0].answers) || {};
        const counted = countChecklistAnswers(ans);
        inCard = counted.total;
        realAnswers = counted.real;
        pendingAnswers = counted.pending;
      } catch (_) { /* ниже отдадим честный ноль */ }

      // ── Позиции — в карточку ОБЪЁМОВ, а не только в чек-лист ──────────
      // Жалоба Дениса 07.12.2026: «Мимир отчитался, что заполнил, а карточка
      // пустая». Заполнялся `tender_analysis_checklists` (13 пунктов), а
      // таблица объёмов карточки живёт в `tender_rp_review_participant_drafts
      // .draft_json.dv_positions`. Мимир туда не писал НИ РАЗУ: `dv` были
      // нулевые и в `report_json`, и в личном черновике автора.
      //
      // Пишем в личный черновик того, кто спросил (`author_user_id`): у
      // каждого РП свой, чужой не трогаем. Если черновика ещё нет — создаём,
      // как это делает карточка при первом открытии.
      let positions_saved = 0;
      let positions_error = null;
      try {
        positions_saved = await persistDraftPositions(db, {
          tenderId: tenderId,
          userId: Number(user && user.id) || null,
          sessionUid: uid,
          positions: state.positions,
          analysis: {
            summary: state.summary || null,
            schedule_days: state.schedule_days != null ? state.schedule_days : null,
            visit_plan: state.visit_plan || null,
            crew: state.crew || null,
            scope: state.scope || null,
            risks: state.risks || null,
            questions: state.questions_for_customer || null,
            recommendation: state.recommendation || null
          }
        });
      } catch (e) {
        positions_error = String(e && e.message ? e.message : e).slice(0, 160);
      }

      if (error && !inCard) {
        return fail('DB_WRITE', 'не удалось: карточка анализа не сохранена — ' + error
          + '. Скажи об этом прямо, не выдавай за успех.');
      }

      return JSON.stringify({
        ok: true,
        session_uid: uid,
        kind: 'analysis',
        tender_id: tenderId,
        saved: true,
        filled_now: filled,
        answers_in_card: inCard,
        answers_real: realAnswers,
        answers_pending_call: pendingAnswers,
        positions_in_card: positions_saved,
        template_total: total,
        message: 'Карточка анализа тендера #' + tenderId + ' сохранена: '
          + 'ответов по существу ' + realAnswers
          + (pendingAnswers ? ', ждут звонка ' + pendingAnswers : '')
          + ' из ' + (total || '—')
          + (filled ? ' (добавлено сейчас: ' + filled + ')' : ' (новых не добавилось — уже были)')
          + ', объёмов в карточке: ' + positions_saved
          + (positions_error ? '. Объёмы не записались: ' + positions_error : '')
          + (error ? '. Часть данных не прошла: ' + error : '')
      });
    }

    // ── CALC: файл кладём в карточку через генератор ──────────────────────
    // В отличие от analysis, здесь нужен документ. Обещать «готово» без файла
    // нельзя (тот же дефект), поэтому вызываем make_excel по-настоящему.
    try {
      const xl = await HANDLERS.make_excel(db, user, {
        session_uid: uid,
        kind: 'smeta',
        tender_id: tenderId
      });
      let parsed = null;
      try { parsed = JSON.parse(String(xl)); } catch (_) { parsed = null; }
      if (parsed && parsed.ok) {
        return JSON.stringify({
          ok: true, session_uid: uid, kind: 'calc', tender_id: tenderId,
          saved: true, file: parsed.file || null, url: parsed.url || null,
          message: 'Смета сохранена в карточку тендера #' + tenderId
        });
      }
      return 'не удалось: смета не сохранена — ' + String(xl).slice(0, 200)
        + '. Скажи причину прямо, не выдавай за успех.';
    } catch (e) {
      return 'не удалось: смета не сохранена — ' + String(e.message || '').slice(0, 160);
    }
  },

  /** Одобрить все позиции ДВ: снимает `approved:false` у каждой. */
  async approve_all(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }
    const state = stageSvc.normalizeState(cur.state);
    const positions = Array.isArray(state.positions) ? state.positions : [];
    if (!positions.length) return 'не удалось: ведомость пуста — одобрять нечего';

    // ── Не одобряем позиции с проблемами ────────────────────────────────
    // «Одобрить всё» при позиции без объёма — значит зафиксировать пустоту
    // как проверенную. Такие оставляем и называем: пусть РП решит.
    let approved = 0;
    const skipped = [];
    for (const p of positions) {
      const probs = Array.isArray(p.problems) ? p.problems : [];
      const blocking = probs.filter((x) => !/примечание|комментар/i.test(String(x)));
      if (blocking.length) {
        skipped.push({ id: p.id, name: String(p.name || '').slice(0, 50), problems: blocking.slice(0, 3) });
        continue;
      }
      p.approved = true;
      approved += 1;
    }

    let saved;
    try {
      saved = await stageSvc.saveStage(db, uid, { stage: cur.stage, state });
    } catch (e) {
      return 'не удалось: не сохранено — ' + (e && e.message ? e.message : 'ошибка');
    }

    return JSON.stringify({
      ok: true, session_uid: uid, version: saved.version,
      approved, skipped: skipped.length,
      skipped_list: skipped.slice(0, 10),
      message: 'Одобрено позиций: ' + approved
        + (skipped.length ? '. Пропущено с проблемами: ' + skipped.length
          + ' (' + skipped.slice(0, 3).map((x) => x.id).join(', ') + ')' : '')
    });
  },

  // ═════════════════════════════════════════════════════════════════════════
  // ЭТАП 3: низкие возможности паритета (23.11.2026)
  // ═════════════════════════════════════════════════════════════════════════

  /**
   * Дозаполнить ДВ по уточнению РП.
   *
   * ── Почему не зовём модель здесь (в отличие от роута) ────────────────
   * Роут `stage/refine` дописывает текст в `tz_text` и запускает модель,
   * которая пересобирает позиции. Внутри агентского цикла это дало бы
   * вложенный вызов модели на 20–40 секунд посреди хода — РП видел бы
   * зависание, а бюджет токенов удваивался.
   *
   * Поэтому инструмент делает ПЕРВУЮ, дешёвую и предсказуемую часть:
   * дописывает уточнение в ТЗ сессии (то же самое, что роут, до вызова
   * модели) и говорит, что дальше нужен `run_analysis` для пересборки.
   * Так РП не теряет текст уточнения, а пересборку запускает осознанно.
   */
  async refine_file(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');
    const message = String(a.message || '').trim();
    const files = Array.isArray(a.files) ? a.files.filter((f) => f && (f.text || f.ocr_text)) : [];
    if (!message && !files.length) {
      return fail('NO_ARG', 'не удалось: нужен текст уточнения (message) или файлы с распознанным текстом (files)');
    }

    const stageSvc = require('./mimir-tender-stages');
    let cur;
    try { cur = await stageSvc.loadStage(db, uid); } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }

    // Дописываем в tz_text — ровно как роут, чтобы следующая пересборка
    // увидела уточнение. История уточнений сохраняется отдельным списком:
    // РП должен видеть, что и когда он добавил.
    const parts = [];
    if (message) parts.push(message);
    for (const f of files) {
      const name = String(f.name || 'файл').slice(0, 120);
      const text = String(f.text || f.ocr_text || '').slice(0, 40000);
      if (text.trim()) parts.push('--- ' + name + ' ---\n' + text);
    }
    const addition = parts.join('\n\n');

    try {
      await db.query(
        `UPDATE tkp_quick_sessions
            SET tz_text = COALESCE(NULLIF(tz_text, ''), '')
                || CASE WHEN COALESCE(tz_text,'') = '' THEN '' ELSE E'\n\n' END || $2,
                updated_at = NOW()
          WHERE session_uid = $1`,
        [uid, addition]);
    } catch (e) {
      return 'не удалось: уточнение не записано — ' + String(e.message || '').slice(0, 140);
    }

    const state = stageSvc.normalizeState(cur.state);
    state.refinements = Array.isArray(state.refinements) ? state.refinements : [];
    state.refinements.push({
      at: new Date().toISOString(),
      by: Number(user && user.id) || null,
      chars: addition.length,
      files: files.map((f) => String(f.name || 'файл').slice(0, 120))
    });
    try { await stageSvc.saveStage(db, uid, { stage: cur.stage, state }); } catch (_) {}

    return JSON.stringify({
      ok: true,
      session_uid: uid,
      chars_added: addition.length,
      refinements_total: state.refinements.length,
      message: 'Уточнение записано в ТЗ сессии (' + addition.length + ' симв.). '
        + 'Чтобы пересобрать ведомость с учётом уточнения — запусти run_analysis. '
        + 'Позиции, которые РП уже правил руками, при пересборке могут измениться.'
    });
  },

  /**
   * Вернуть сессию в указанный этап, очистив состояние.
   *
   * Полный сброс — необратимо: позиции, пробелы и смета исчезают. Поэтому
   * в WRITE_TOOLS, и в ответе прямо говорим, что потеряно.
   */
  async reset_stage(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    const to = String(a.to || 'intake').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');

    const stageSvc = require('./mimir-tender-stages');
    if (!stageSvc.isStage(to)) {
      return 'не удалось: неизвестный этап «' + to + '». Доступны: '
        + (Array.isArray(stageSvc.STAGES) ? stageSvc.STAGES.join(', ') : 'intake, read, …');
    }

    // Фиксируем, что было — иначе «сбросил» не отличить от «ничего не было».
    let before = null;
    try {
      const cur = await stageSvc.loadStage(db, uid);
      const st = stageSvc.normalizeState(cur.state);
      before = {
        stage: cur.stage,
        positions: (st.positions || []).length,
        gaps: (st.gaps || []).length,
        has_smeta: !!(st.smeta || (st.calc && st.calc.smeta))
      };
    } catch (e) {
      return 'не удалось: ' + (e && e.message ? e.message : 'сессия не прочитана');
    }

    let row;
    try {
      row = (await db.query(
        `UPDATE tkp_quick_sessions
            SET stage = $2, stage_state = '{"v":1}'::jsonb,
                stage_version = stage_version + 1, stage_updated_at = NOW(), updated_at = NOW()
          WHERE session_uid = $1
          RETURNING stage, stage_version`, [uid, to])).rows[0];
    } catch (e) {
      return 'не удалось: сброс не сохранён — ' + String(e.message || '').slice(0, 140);
    }
    if (!row) return 'не удалось: сессии ' + uid + ' нет';

    return JSON.stringify({
      ok: true,
      session_uid: uid,
      stage: row.stage,
      version: Number(row.stage_version),
      lost: before,
      message: 'Сессия сброшена на этап «' + to + '». Потеряно: позиций '
        + before.positions + ', пробелов ' + before.gaps
        + (before.has_smeta ? ', смета' : '')
        + '. Отменить это нельзя.'
    });
  },

  /**
   * Пометить сессию брошенной (`status='abandoned'`), как кнопка в карточке.
   *
   * Строку НЕ удаляем: на неё ссылаются документы, письма и журнал прогонов.
   * Физическое удаление сломало бы связи — поэтому «удаление» здесь значит
   * «убрать из работы».
   */
  async delete_session(db, user, args) {
    const a = args || {};
    const uid = String(a.session_uid || '').trim();
    if (!uid) return fail('NO_ARG', 'не удалось: нужен session_uid');

    const userId = Number(user && user.id) || null;
    // ── Колонка владельца — `author_id`, а не `created_by` ──────────────
    // Проверено по живой схеме 23.11.2026: в `tkp_quick_sessions` нет
    // `created_by`. С несуществующей колонкой запрос падал целиком, и
    // инструмент не закрывал НИЧЕГО (при этом `.catch` возвращал rowCount 0,
    // то есть отказ выглядел как «сессия чужая»).
    const r = await db.query(
      `UPDATE tkp_quick_sessions SET status='abandoned', updated_at=NOW()
        WHERE session_uid = $1 AND author_id = $2`,
      [uid, userId]).catch(() => ({ rowCount: 0 }));
    if (!r.rowCount) {
      // Не наша сессия или её нет — говорим прямо, без «удалено» в пустоту.
      const exists = (await db.query(
        'SELECT author_id FROM tkp_quick_sessions WHERE session_uid = $1', [uid]
      ).catch(() => ({ rows: [] }))).rows[0];
      if (!exists) return 'не удалось: сессии ' + uid + ' нет';
      return 'нельзя: эта сессия создана другим сотрудником (id '
        + (exists.author_id || '?') + ') — закрыть её может только он '
        + 'или руководитель в карточке';
    }
    return JSON.stringify({
      ok: true, session_uid: uid,
      message: 'Сессия убрана из работы (помечена брошенной). Данные сохранены: '
        + 'документы и переписка на неё ссылаются'
    });
  },

  async attach_agent_file(db, user, args) {
    const files = require('./agent-file-tools');
    const uid = Number(user && user.id) || 0;
    if (!uid) return 'не удалось: не определён пользователь';

    const a = args || {};
    const ref = { tender_id: Number(a.tender_id) || null, pre_tender_id: Number(a.pre_tender_id) || null };
    if (ref.tender_id || ref.pre_tender_id) {
      const acc = await assertObjectAccess(db, user, ref);
      if (!acc || acc.ok === false) {
        return 'нет доступа: ' + ((acc && acc.error) || 'объект недоступен этому пользователю');
      }
    }
    return files.attachAgentFile(uid, a);
  },

  // ═══════════════════════════════════════════════════════════════════════
  // Пакет I + J (03.12.2026): допуска / звонки / склад WRITE
  // Добавлено в конец HANDLERS — меньше конфликтов с параллельными агентами.
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Допуска бригады + НД + заявки на оформление по людям работы.
   * @param {object} db
   * @param {object} user
   * @param {{work_id?:number, tender_id?:number, employee_id?:number, limit?:number}} args
   */
  async get_permits(db, user, args) {
    const a = args || {};
    let workId = Number(a.work_id) || 0;
    const tenderId = Number(a.tender_id) || 0;
    const onlyEmp = Number(a.employee_id) || 0;
    const lim = Math.min(100, Math.max(1, Number(a.limit) || 40));

    if (!workId && tenderId) {
      const w = (await db.query(
        `SELECT id FROM works WHERE tender_id = $1 AND deleted_at IS NULL
         ORDER BY id DESC LIMIT 1`, [tenderId]
      ).catch(() => ({ rows: [] }))).rows[0];
      if (w) workId = Number(w.id);
    }
    // D-580 (WP2-2.5): NO_ARG только когда не передан НИ ОДИН id. Если
    // передан tender_id, а работы по нему ещё нет — это NOT_FOUND с
    // объяснением, а не «нужен work_id» (раньше модель ходила по кругу,
    // пытаясь создать работу).
    if (!workId && !onlyEmp && tenderId) {
      return fail('NOT_FOUND', 'по тендеру #' + tenderId
        + ' работа ещё не создана — допусков и бригады нет; передай employee_id '
        + 'или дождись создания работы', hintForCode('NOT_FOUND'));
    }
    if (!workId && !onlyEmp) {
      return fail('NO_ARG', 'не удалось: нужен work_id, tender_id или employee_id');
    }

    const parts = [];

    // ── Требования проекта ──────────────────────────────────────────────
    if (workId) {
      const reqs = (await db.query(
        `SELECT wpr.id, wpr.is_mandatory, wpr.role_key, wpr.notes, wpr.no_permits_required,
                pt.name AS type_name, pt.code AS type_code
           FROM work_permit_requirements wpr
           LEFT JOIN permit_types pt ON pt.id = wpr.permit_type_id
          WHERE wpr.work_id = $1
          ORDER BY wpr.role_key NULLS FIRST, pt.sort_order NULLS FIRST, wpr.id
          LIMIT 50`,
        [workId]
      ).catch(() => ({ rows: [] }))).rows;
      if (reqs.length) {
        parts.push('Требования допусков работы #' + workId + ' (' + reqs.length + '):');
        reqs.forEach((r) => {
          if (r.no_permits_required) {
            parts.push('  · допуска не требуются'
              + (r.role_key ? ' [' + r.role_key + ']' : ''));
            return;
          }
          parts.push('  · ' + firstOf(r.type_name, r.type_code, 'тип #' + r.id)
            + (r.is_mandatory ? ' · обязательный' : '')
            + (r.role_key ? ' · роль ' + r.role_key : '')
            + (r.notes ? ' · ' + String(r.notes).slice(0, 80) : ''));
        });
      } else {
        parts.push('Требования допусков работы #' + workId + ': не заданы.');
      }
    }

    // ── Состав бригады ──────────────────────────────────────────────────
    let empIds = [];
    if (onlyEmp) {
      empIds = [onlyEmp];
    } else if (workId) {
      const asg = (await db.query(
        `SELECT employee_id FROM employee_assignments
          WHERE work_id = $1 AND COALESCE(is_active, true) = true`,
        [workId]
      ).catch(() => ({ rows: [] }))).rows;
      empIds = asg.map((x) => Number(x.employee_id)).filter((x) => x > 0);
      if (!empIds.length) {
        const w = (await db.query(
          'SELECT staff_ids_json FROM works WHERE id = $1', [workId]
        ).catch(() => ({ rows: [] }))).rows[0];
        const raw = w && Array.isArray(w.staff_ids_json) ? w.staff_ids_json : [];
        empIds = raw.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
      }
    }

    // ── Действующие employee_permits ────────────────────────────────────
    if (empIds.length) {
      const perms = (await db.query(
        `SELECT ep.id, ep.employee_id, ep.expiry_date,
                COALESCE(e.full_name, e.fio, 'ID ' || e.id) AS fio,
                COALESCE(pt.name, ep.permit_type, 'прочее') AS type_name,
                CASE
                  WHEN ep.expiry_date IS NULL THEN 'active'
                  WHEN ep.expiry_date < CURRENT_DATE THEN 'expired'
                  WHEN ep.expiry_date <= CURRENT_DATE + INTERVAL '14 days' THEN 'expiring_14'
                  WHEN ep.expiry_date <= CURRENT_DATE + INTERVAL '30 days' THEN 'expiring_30'
                  ELSE 'active'
                END AS status
           FROM employee_permits ep
           JOIN employees e ON e.id = ep.employee_id
           LEFT JOIN permit_types pt ON pt.id = ep.type_id
          WHERE ep.employee_id = ANY($1::int[])
            AND COALESCE(ep.is_active, true) = true
          ORDER BY e.fio, pt.sort_order NULLS LAST, ep.expiry_date NULLS LAST
          LIMIT $2`,
        [empIds, lim]
      ).catch(() => ({ rows: [] }))).rows;
      if (perms.length) {
        parts.push('Допуска людей (' + perms.length + '):');
        perms.forEach((p) => {
          parts.push('  · ' + p.fio + ' — ' + p.type_name
            + (p.expiry_date ? ' до ' + String(p.expiry_date).slice(0, 10) : '')
            + (p.status !== 'active' ? ' · ' + p.status : ''));
        });
      } else {
        parts.push('Допуска у закреплённых (' + empIds.length + ' чел.): не найдены.');
      }

      // Заявки на оформление, где фигурируют эти люди
      const apps = (await db.query(
        `SELECT pa.id, pa.number, pa.title, pa.status, pa.created_at,
                COUNT(DISTINCT pai.employee_id)::int AS people
           FROM permit_applications pa
           JOIN permit_application_items pai ON pai.application_id = pa.id
          WHERE pai.employee_id = ANY($1::int[])
          GROUP BY pa.id
          ORDER BY pa.id DESC
          LIMIT 10`,
        [empIds]
      ).catch(() => ({ rows: [] }))).rows;
      if (apps.length) {
        parts.push('Заявки на оформление (' + apps.length + '):');
        apps.forEach((ap) => {
          parts.push('  · #' + ap.id
            + (ap.number ? ' ' + ap.number : '')
            + (ap.title ? ' — ' + String(ap.title).slice(0, 60) : '')
            + ' | ' + firstOf(ap.status, '—')
            + ' | людей ' + ap.people);
        });
      }
    } else if (workId) {
      parts.push('Бригада работы #' + workId + ' не закреплена — допуска людей нечего сверять.');
    }

    // ── Наряды-допуски (НД) ─────────────────────────────────────────────
    if (workId) {
      const nds = (await db.query(
        `SELECT p.id, p.number, p.status, p.form_code, p.starts_at, p.ends_at,
                left(COALESCE(p.work_content, ''), 80) AS content,
                (SELECT COUNT(*)::int FROM nd_permit_crew c WHERE c.permit_id = p.id) AS crew_count
           FROM nd_permits p
          WHERE p.work_id = $1
          ORDER BY p.id DESC
          LIMIT 20`,
        [workId]
      ).catch(() => ({ rows: [] }))).rows;
      if (nds.length) {
        parts.push('Наряды-допуски (' + nds.length + '):');
        nds.forEach((n) => {
          parts.push('  · #' + n.id
            + (n.number ? ' ' + n.number : '')
            + ' | ' + firstOf(n.status, '—')
            + (n.form_code ? ' | ' + n.form_code : '')
            + (n.starts_at ? ' с ' + String(n.starts_at).slice(0, 10) : '')
            + (n.ends_at ? ' по ' + String(n.ends_at).slice(0, 10) : '')
            + ' | бригада ' + (n.crew_count || 0)
            + (n.content ? ' — ' + n.content : ''));
        });
      } else {
        parts.push('Наряды-допуски работы #' + workId + ': нет.');
      }
    }

    if (!parts.length) {
      return 'не найдено: по указанным параметрам допусков нет';
    }
    return clip(parts.join('\n'));
  },

  /**
   * Готовность бригады: compliance обязательных допусков + readiness_status + НД.
   * @param {object} db
   * @param {object} user
   * @param {{work_id?:number, tender_id?:number}} args
   */
  async check_crew_ready(db, user, args) {
    const a = args || {};
    let workId = Number(a.work_id) || 0;
    const tenderId = Number(a.tender_id) || 0;
    if (!workId && tenderId) {
      const w = (await db.query(
        `SELECT id FROM works WHERE tender_id = $1 AND deleted_at IS NULL
         ORDER BY id DESC LIMIT 1`, [tenderId]
      ).catch(() => ({ rows: [] }))).rows[0];
      if (w) workId = Number(w.id);
    }
    // D-580 (WP2-2.5): при переданном tender_id без работы — NOT_FOUND, а не
    // NO_ARG (модель не должна думать, что забыла аргумент).
    if (!workId && tenderId) {
      return fail('NOT_FOUND', 'по тендеру #' + tenderId
        + ' работа ещё не создана — бригады и допусков нет; дождись создания работы',
        hintForCode('NOT_FOUND'));
    }
    if (!workId) {
      return fail('NO_ARG', 'не удалось: нужен work_id или tender_id');
    }

    const work = (await db.query(
      `SELECT id, work_title, staff_ids_json FROM works
        WHERE id = $1 AND deleted_at IS NULL LIMIT 1`, [workId]
    ).catch(() => ({ rows: [] }))).rows[0];
    if (!work) return 'не найдено: работы #' + workId + ' нет';

    // Требования + назначения — логика как GET /api/permits/work/:id/compliance
    const requirements = (await db.query(
      `SELECT permit_type_id, is_mandatory, role_key
         FROM work_permit_requirements
        WHERE work_id = $1 AND permit_type_id IS NOT NULL`,
      [workId]
    ).catch(() => ({ rows: [] }))).rows;

    const assignments = (await db.query(
      `SELECT ea.employee_id,
              COALESCE(e.full_name, e.fio, 'ID ' || e.id) AS employee_name,
              e.role_tag, e.position, e.readiness_status, e.readiness_date,
              e.readiness_reason
         FROM employee_assignments ea
         JOIN employees e ON e.id = ea.employee_id
        WHERE ea.work_id = $1 AND COALESCE(ea.is_active, true) = true`,
      [workId]
    ).catch(() => ({ rows: [] }))).rows;

    let crew = assignments.slice();
    if (!crew.length) {
      const raw = Array.isArray(work.staff_ids_json) ? work.staff_ids_json : [];
      const ids = raw.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
      if (ids.length) {
        crew = (await db.query(
          `SELECT id AS employee_id,
                  COALESCE(full_name, fio, 'ID ' || id) AS employee_name,
                  role_tag, position, readiness_status, readiness_date, readiness_reason
             FROM employees WHERE id = ANY($1::int[])`,
          [ids]
        ).catch(() => ({ rows: [] }))).rows;
      }
    }

    if (!crew.length) {
      return clip('Работа #' + workId + ' (' + firstOf(work.work_title, '—')
        + '): бригада не закреплена — готовность проверить нельзя.');
    }

    const empIds = crew.map((c) => Number(c.employee_id));
    const permits = (await db.query(
      `SELECT employee_id, type_id
         FROM employee_permits
        WHERE employee_id = ANY($1::int[])
          AND COALESCE(is_active, true) = true
          AND (expiry_date IS NULL OR expiry_date >= CURRENT_DATE)`,
      [empIds]
    ).catch(() => ({ rows: [] }))).rows;
    const permitSet = new Set(permits.map((p) => p.employee_id + '_' + p.type_id));

    const typeNames = {};
    if (requirements.length) {
      const tids = [...new Set(requirements.map((r) => r.permit_type_id))];
      const tn = (await db.query(
        'SELECT id, name FROM permit_types WHERE id = ANY($1::int[])', [tids]
      ).catch(() => ({ rows: [] }))).rows;
      tn.forEach((t) => { typeNames[t.id] = t.name; });
    }

    const lines = [];
    let teamReady = true;
    const READY_OK = new Set(['ready', 'on_site', 'approved']);
    crew.forEach((c) => {
      const role = c.role_tag || c.position || null;
      const reqForEmp = requirements.filter((r) => !r.role_key || r.role_key === role);
      const missing = [];
      reqForEmp.forEach((r) => {
        if (!r.is_mandatory) return;
        if (!permitSet.has(c.employee_id + '_' + r.permit_type_id)) {
          missing.push(typeNames[r.permit_type_id] || ('тип #' + r.permit_type_id));
        }
      });
      const rs = String(c.readiness_status || 'unknown');
      const readinessOk = READY_OK.has(rs) || (rs === 'ready');
      // unknown / not_ready / archive — не готовы к выезду
      const personOk = missing.length === 0 && rs !== 'not_ready' && rs !== 'archive';
      if (!personOk) teamReady = false;
      lines.push('· ' + c.employee_name
        + (role ? ' (' + role + ')' : '')
        + ' | готовность: ' + rs
        + (c.readiness_date ? ' с ' + String(c.readiness_date).slice(0, 10) : '')
        + (c.readiness_reason ? ' · ' + c.readiness_reason : '')
        + (missing.length
          ? ' | НЕТ обязательных: ' + missing.join(', ')
          : (reqForEmp.length ? ' | допуска OK' : ' | требований нет'))
        + (personOk ? '' : ' · НЕ ГОТОВ'));
      if (!readinessOk && personOk === false && missing.length === 0 && rs === 'unknown') {
        /* already marked */
      }
    });

    // Если требований нет — team_ready по допускам = true (как в API),
    // но not_ready/archive всё равно валят итог.
    if (requirements.length === 0) {
      const blocked = crew.filter((c) => {
        const rs = String(c.readiness_status || 'unknown');
        return rs === 'not_ready' || rs === 'archive';
      });
      teamReady = blocked.length === 0;
    }

    const ndOpen = (await db.query(
      `SELECT COUNT(*)::int AS c FROM nd_permits
        WHERE work_id = $1 AND status IN ('issued', 'active', 'extended')`,
      [workId]
    ).catch(() => ({ rows: [{ c: 0 }] }))).rows[0];

    const head = 'Работа #' + workId + ' (' + firstOf(work.work_title, '—') + ')\n'
      + 'Итог: ' + (teamReady ? 'БРИГАДА ГОТОВА' : 'НЕ ГОТОВА')
      + ' · людей ' + crew.length
      + ' · требований допусков ' + requirements.length
      + ' · открытых НД ' + (ndOpen && ndOpen.c ? ndOpen.c : 0);

    return clip(head + '\n' + lines.join('\n'));
  },

  /**
   * Сводка звонков по ИНН / заказчику работы или тендера.
   * @param {object} db
   * @param {object} user
   * @param {{client_inn?:string, work_id?:number, tender_id?:number, limit?:number}} args
   */
  async get_call_summary(db, user, args) {
    const a = args || {};
    let inn = String(a.client_inn || '').replace(/\D/g, '');
    const workId = Number(a.work_id) || 0;
    const tenderId = Number(a.tender_id) || 0;
    const lim = Math.min(30, Math.max(1, Number(a.limit) || 10));
    let label = inn ? ('ИНН ' + inn) : '';

    if (!inn && workId) {
      const w = (await db.query(
        'SELECT customer_inn, customer_name FROM works WHERE id = $1 LIMIT 1',
        [workId]
      ).catch(() => ({ rows: [] }))).rows[0];
      if (w) {
        inn = String(w.customer_inn || '').replace(/\D/g, '');
        label = firstOf(w.customer_name, inn ? 'ИНН ' + inn : '', 'работа #' + workId);
      }
    }
    if (!inn && tenderId) {
      const t = (await db.query(
        'SELECT customer_inn, customer_name FROM tenders WHERE id = $1 LIMIT 1',
        [tenderId]
      ).catch(() => ({ rows: [] }))).rows[0];
      if (t) {
        inn = String(t.customer_inn || '').replace(/\D/g, '');
        label = firstOf(t.customer_name, inn ? 'ИНН ' + inn : '', 'тендер #' + tenderId);
      }
    }
    if (!inn) {
      return fail('NO_ARG', 'не удалось: нужен client_inn, work_id или tender_id с ИНН заказчика');
    }
    if (!label) label = 'ИНН ' + inn;

    const rows = (await db.query(
      `SELECT id, direction, client_number, started_at, duration_seconds,
              left(COALESCE(ai_summary, note, ''), 220) AS topic,
              left(COALESCE(outcome, disconnect_reason, ''), 80) AS result,
              ai_analysis_status
         FROM call_history
        WHERE client_inn = $1
        ORDER BY COALESCE(started_at, created_at) DESC NULLS LAST
        LIMIT $2`,
      [inn, lim]
    ).catch(() => ({ rows: [] }))).rows;

    if (!rows.length) {
      return 'Звонков по ' + label + ' (ИНН ' + inn + '): не найдено.';
    }

    const total = (await db.query(
      `SELECT count(*)::int AS c, coalesce(sum(duration_seconds),0)::int AS sec
         FROM call_history WHERE client_inn = $1`,
      [inn]
    ).catch(() => ({ rows: [{ c: rows.length, sec: 0 }] }))).rows[0];

    const lines = rows.map((cl) => {
      const dur = Number(cl.duration_seconds) || 0;
      const mm = Math.floor(dur / 60);
      const ss = dur % 60;
      return '· ' + (cl.started_at ? String(cl.started_at).slice(0, 16).replace('T', ' ') : '—')
        + ' | ' + firstOf(cl.direction, '—')
        + (cl.client_number ? ' · ' + cl.client_number : '')
        + ' · ' + mm + ':' + String(ss).padStart(2, '0')
        + (cl.topic ? '\n  тема: ' + cl.topic : '')
        + (cl.result ? '\n  итог: ' + cl.result : '');
    });

    const head = 'Звонки: ' + label + ' · ИНН ' + inn
      + ' · всего ' + (total && total.c != null ? total.c : rows.length)
      + (total && total.sec
        ? ' · суммарно ' + Math.round(total.sec / 60) + ' мин'
        : '')
      + ' · показаны последние ' + rows.length + ':';
    return clip(head + '\n' + lines.join('\n'));
  },

  /**
   * Резерв МТР под работу — тот же путь, что POST /api/stock/reserve.
   * @param {object} db
   * @param {object} user
   * @param {{product_id:number, qty:number, work_id:number, warehouse_id?:number, location_id?:number, notes?:string}} args
   */
  async reserve_stock(db, user, args) {
    const a = args || {};
    const productId = Number(a.product_id) || 0;
    const qty = parseFloat(a.qty);
    const workId = Number(a.work_id) || 0;
    if (!productId || !(qty > 0) || !workId) {
      return fail('NO_ARG', 'не удалось: нужны product_id, qty>0 и work_id');
    }

    const work = (await db.query(
      `SELECT id, work_title FROM works WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
      [workId]
    ).catch(() => ({ rows: [] }))).rows[0];
    if (!work) return 'не найдено: работы #' + workId + ' нет';

    const prod = (await db.query(
      `SELECT id, name, unit FROM products WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
      [productId]
    ).catch(() => ({ rows: [] }))).rows[0];
    if (!prod) return 'не найдено: товара #' + productId + ' нет';

    const { reserveStock } = require('../utils/stock-ops');
    const runTx = typeof db.transaction === 'function'
      ? (fn) => db.transaction(fn)
      : async (fn) => {
        // D-458: одно соединение на всю транзакцию (пул иначе даёт разные).
        const client = await db.connect();
        try {
          await client.query('BEGIN');
          const r = await fn(client);
          await client.query('COMMIT');
          return r;
        } catch (e) {
          try { await client.query('ROLLBACK'); } catch (_) { /* dead client */ }
          throw e;
        } finally {
          client.release();
        }
      };

    try {
      const result = await runTx(async (client) => {
        let wh = Number(a.warehouse_id) || 0;
        if (!wh) {
          const main = (await client.query(
            'SELECT id FROM warehouses WHERE is_main=true AND is_active=true ORDER BY id LIMIT 1'
          )).rows[0];
          wh = main ? Number(main.id) : 0;
        }
        if (!wh) {
          const err = new Error('не найден главный склад');
          err.code = 'NO_WAREHOUSE';
          throw err;
        }
        const r = await reserveStock(client, {
          product_id: productId,
          warehouse_id: wh,
          location_id: a.location_id != null ? Number(a.location_id) : null,
          qty,
          work_id: workId,
          reserved_by: Number(user && user.id) || null,
          notes: a.notes ? String(a.notes).slice(0, 500) : ('Резерв Мимира под работу #' + workId)
        });
        return { warehouse_id: wh, reservation_id: r.reservation_id, new_reserved: r.new_reserved };
      });
      return clip('Зарезервировано: ' + qty + ' ' + firstOf(prod.unit, 'шт')
        + ' «' + prod.name + '» (#' + productId + ')'
        + ' под работу #' + workId + ' (' + firstOf(work.work_title, '—') + ')'
        + ' · склад #' + result.warehouse_id
        + ' · reservation_id=' + result.reservation_id);
    } catch (e) {
      if (e && e.code === 'RESERVED') {
        return fail('CONFLICT', 'не удалось: недостаточно свободного остатка'
          + (e.available != null ? ' (доступно ' + e.available + ')' : ''));
      }
      if (e && e.code === 'NO_WAREHOUSE') {
        return fail('NOT_FOUND', 'не удалось: ' + e.message);
      }
      throw e;
    }
  },

  /**
   * Выдача МТР на работу — тот же путь, что POST /api/stock/issue.
   * @param {object} db
   * @param {object} user
   * @param {{product_id:number, qty:number, work_id:number, warehouse_id?:number, location_id?:number, unit?:string, reason?:string}} args
   */
  async issue_stock(db, user, args) {
    const a = args || {};
    const productId = Number(a.product_id) || 0;
    const qty = parseFloat(a.qty);
    const workId = Number(a.work_id) || 0;
    if (!productId || !(qty > 0) || !workId) {
      return fail('NO_ARG', 'не удалось: нужны product_id, qty>0 и work_id');
    }

    const work = (await db.query(
      `SELECT id, work_title FROM works WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
      [workId]
    ).catch(() => ({ rows: [] }))).rows[0];
    if (!work) return 'не найдено: работы #' + workId + ' нет';

    const prod = (await db.query(
      `SELECT id, name, unit FROM products WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
      [productId]
    ).catch(() => ({ rows: [] }))).rows[0];
    if (!prod) return 'не найдено: товара #' + productId + ' нет';

    const unit = String(a.unit || prod.unit || 'шт').slice(0, 20);
    const reason = String(a.reason || ('Выдача Мимира на работу #' + workId)).slice(0, 500);
    const locationId = a.location_id != null ? Number(a.location_id) : null;

    const runTx = typeof db.transaction === 'function'
      ? (fn) => db.transaction(fn)
      : async (fn) => {
        // D-458: одно соединение на всю транзакцию (пул иначе даёт разные).
        const client = await db.connect();
        try {
          await client.query('BEGIN');
          const r = await fn(client);
          await client.query('COMMIT');
          return r;
        } catch (e) {
          try { await client.query('ROLLBACK'); } catch (_) { /* dead client */ }
          throw e;
        } finally {
          client.release();
        }
      };

    try {
      const result = await runTx(async (client) => {
        let wh = Number(a.warehouse_id) || 0;
        if (!wh) {
          const main = (await client.query(
            'SELECT id FROM warehouses WHERE is_main=true AND is_active=true ORDER BY id LIMIT 1'
          )).rows[0];
          wh = main ? Number(main.id) : 0;
        }
        if (!wh) {
          const err = new Error('не найден главный склад');
          err.code = 'NO_WAREHOUSE';
          throw err;
        }

        // applyDelta с respectReserved — копия логики src/routes/stock.js
        const sel = await client.query(
          `SELECT id, quantity, reserved_qty FROM stock
            WHERE product_id=$1 AND warehouse_id=$2
              AND location_id IS NOT DISTINCT FROM $3 FOR UPDATE`,
          [productId, wh, locationId]
        );
        if (!sel.rows[0]) {
          const err = new Error('INSUFFICIENT');
          err.code = 'INSUFFICIENT';
          throw err;
        }
        const next = parseFloat(sel.rows[0].quantity) - qty;
        if (next < 0) {
          const err = new Error('INSUFFICIENT');
          err.code = 'INSUFFICIENT';
          throw err;
        }
        const reserved = parseFloat(sel.rows[0].reserved_qty || 0);
        if (next < reserved) {
          const err = new Error('RESERVED');
          err.code = 'RESERVED';
          err.available = parseFloat(sel.rows[0].quantity) - reserved;
          throw err;
        }
        await client.query(
          'UPDATE stock SET quantity=$1, updated_at=NOW() WHERE id=$2',
          [next, sel.rows[0].id]
        );
        await client.query(
          `INSERT INTO stock_movements(
             product_id, from_warehouse_id, from_location_id,
             qty, unit, movement_type, ref_type, ref_id, reason, created_by)
           VALUES($1,$2,$3,$4,$5,'issue','manual',$6,$7,$8)`,
          [
            productId, wh, locationId, qty, unit, workId, reason,
            Number(user && user.id) || null
          ]
        );
        return { warehouse_id: wh, new_qty: next };
      });

      return clip('Выдано: ' + qty + ' ' + unit
        + ' «' + prod.name + '» (#' + productId + ')'
        + ' на работу #' + workId + ' (' + firstOf(work.work_title, '—') + ')'
        + ' · склад #' + result.warehouse_id
        + ' · остаток после выдачи ' + result.new_qty);
    } catch (e) {
      if (e && e.code === 'INSUFFICIENT') {
        return fail('CONFLICT', 'не удалось: недостаточно остатка на складе');
      }
      if (e && e.code === 'RESERVED') {
        return fail('CONFLICT', 'не удалось: часть зарезервирована'
          + (e.available != null ? ' (доступно ' + e.available + ')' : ''));
      }
      if (e && e.code === 'NO_WAREHOUSE') {
        return fail('NOT_FOUND', 'не удалось: ' + e.message);
      }
      throw e;
    }
  },

  // ═════════════════════════════════════════════════════════════════════════
  // ГЛУБОКИЙ АНАЛИЗ L1/L2/L3 (18.12.2026)
  // ═════════════════════════════════════════════════════════════════════════
  async research_plan(db, user, args) {
    const research = require('./mimir-research');
    const a = args || {};
    const convId = Number(a.__conversationId || a.conversation_id) || 0;
    if (!convId) {
      return fail('NO_ARG', 'не удалось: нет conversation_id для плана исследования');
    }
    const goal = String(a.goal || '').trim();
    if (!goal) return fail('NO_ARG', 'не удалось: укажи goal — цель исследования');
    const level = a.level === 'L2' ? 'L2' : 'L3';
    let checklist = null;
    if (Array.isArray(a.checklist) && a.checklist.length) {
      checklist = a.checklist.map((item, i) => ({
        id: String((item && item.id) || ('step_' + (i + 1))),
        title: String((item && (item.title || item.name)) || item.id || ('Пункт ' + (i + 1))),
        done: false,
      }));
    }
    const state = await research.ensurePlan(db, convId, { level, goal, checklist });
    if (!state) {
      return 'План принят локально (таблица research ещё не применена на этом стенде). '
        + 'Цель: ' + goal + '. Уровень: ' + level;
    }
    return 'План исследования сохранён.\n' + research.formatStatusText(state);
  },

  async research_note(db, user, args) {
    const research = require('./mimir-research');
    const a = args || {};
    const convId = Number(a.__conversationId || a.conversation_id) || 0;
    if (!convId) return fail('NO_ARG', 'не удалось: нет conversation_id');
    const text = String(a.text || '').trim();
    if (!text) return fail('NO_ARG', 'не удалось: пустая заметка');
    let state = await research.addNote(db, convId, {
      text,
      source: a.source,
      numbers: a.numbers,
    });
    if (a.checklist_id) {
      const before = await research.loadState(db, convId);
      const target = before ? research.resolveChecklistItem(before.checklist || [], a.checklist_id) : null;
      state = await research.markChecklist(db, convId, a.checklist_id, {
        done: a.done !== false && !a.skipped,
        skipped: !!a.skipped,
        note: text.slice(0, 200),
      });
      if (!target) {
        return 'Заметка записана, но пункт «' + a.checklist_id + '» не найден в чек-листе — '
          + 'укажи id пункта (docs, volumes, customer, market, risks, verdict). '
          + 'Всего заметок: ' + (Array.isArray(state && state.notes) ? state.notes.length : '?');
      }
    }
    if (!state) return 'Заметка принята (таблица research недоступна): ' + text.slice(0, 300);
    return 'Заметка записана. Всего заметок: '
      + (Array.isArray(state.notes) ? state.notes.length : '?')
      + (a.checklist_id ? '. Пункт «' + a.checklist_id + '» обновлён.' : '');
  },

  async research_status(db, user, args) {
    const research = require('./mimir-research');
    const a = args || {};
    const convId = Number(a.__conversationId || a.conversation_id) || 0;
    if (!convId) return fail('NO_ARG', 'не удалось: нет conversation_id');
    const state = await research.loadState(db, convId);
    return research.formatStatusText(state);
  },

  async research_finish(db, user, args) {
    const research = require('./mimir-research');
    const a = args || {};
    const convId = Number(a.__conversationId || a.conversation_id) || 0;
    if (!convId) return fail('NO_ARG', 'не удалось: нет conversation_id');
    const verdict = String(a.verdict || '').trim();
    if (!verdict) return fail('NO_ARG', 'не удалось: укажи verdict');
    const findings = {
      verdict,
      summary: String(a.summary || '').slice(0, 4000),
      gaps: String(a.gaps || '').slice(0, 2000),
      at: new Date().toISOString(),
    };
    const state = await research.finishResearch(db, convId, findings);
    return 'Исследование закрыто.\nВердикт: ' + verdict
      + (findings.gaps ? '\nПробелы: ' + findings.gaps : '')
      + '\n' + research.formatStatusText(state);
  },

  async load_skill(db, user, args) {
    const skills = require('./mimir-skills');
    const name = String((args && args.name) || '').trim();
    const r = skills.loadSkill(name);
    if (!r.ok) return fail('NO_ARG', 'не удалось: ' + r.error);
    return 'Скил «' + r.name + '» загружен'
      + (r.cached ? ' (из кэша)' : '') + ':\n\n' + r.text;
  },

  /**
   * D-580 (WP3-3.2): поиск сотрудников по ФИО (для голоса Олава и чата).
   * Возвращает ФИО + id + должность, чтобы модель называла человека, а не id.
   */
  async search_employees(db, user, args) {
    const people = require('./mimir-people');
    const a = args || {};
    const r = await people.searchEmployees(db, a.query, a.limit);
    if (!r.ok) return fail('NO_ARG', 'не удалось: ' + r.error);
    if (!r.rows.length) {
      return 'не найдено: сотрудников по «' + String(a.query || '').trim()
        + '» нет. Попробуй варианты написания (Гажилиев/Гажелиев) или должность.';
    }
    const lines = r.rows.map((x) => '#' + x.id + ' ' + (x.full_name || 'Без ФИО')
      + (x.position ? ' — ' + x.position : '')
      + (x.is_active === false ? ' (неактивен)' : ''));
    return clip('Найдено ' + r.rows.length + ':\n' + lines.join('\n')
      + '\n\nВ ответе человеку называй ФИО и должность (не id). Подробнее — get_employee(id).');
  },

  async get_employee(db, user, args) {
    const people = require('./mimir-people');
    const a = args || {};
    const r = await people.getEmployee(db, a.id);
    if (!r.ok) return r.notFound ? fail('NOT_FOUND', 'не найдено: ' + r.error) : fail('DB_QUERY', 'не удалось: ' + r.error);
    const x = r.row;
    const parts = ['ФИО: ' + (x.full_name || 'не указано')];
    for (const [k, label] of [['position', 'Должность'], ['phone', 'Телефон'], ['email', 'Почта'],
      ['role_tag', 'Роль'], ['is_active', 'Активен'], ['readiness_status', 'Готовность']]) {
      if (x[k] != null && x[k] !== '') parts.push(label + ': ' + x[k]);
    }
    return clip('Сотрудник #' + x.id + '\n' + parts.join('\n'));
  },

  async get_user_activity(db, user, args) {
    const people = require('./mimir-people');
    const a = args || {};
    const r = await people.getUserActivity(db, a.user_id);
    if (!r.ok) return fail('NO_ARG', 'не удалось: ' + r.error);
    return clip(r.message);
  },

  /**
   * Кто был в офисе / график офиса и часы по СКУД за дату (26.12.2026).
   *
   * Зачем: в голосе и в чате на «кто сегодня был в офисе» модель шла по пути
   * describe_schema → query_data (2+ шагов) и на 12-секундном дедлайне
   * отвечала «данных нет». Один вызов даёт статусы staff_plan и часы
   * office_hours_daily с ФИО/должностью; пусто за дату — так и говорит с датой.
   * Права — через tableAllowedForRole (модуль office_schedule), как в UI.
   */
  async get_office_schedule(db, user, args) {
    const { mskDay, hhmmWallClock } = require('../lib/msk');
    const a = args || {};
    const today = mskDay();
    // Дата: явная YYYY-MM-DD или сегодня МСК; «вчера» считай от даты МСК в промпте.
    let date = String(a.date || '').trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) date = today;
    const mode = ['board', 'hours', 'both'].includes(String(a.mode || '')) ? String(a.mode) : 'both';

    const acc = await mimirSchema.tableAllowedForRole(db, user, 'office_hours_daily');
    if (!acc || !acc.ok) {
      return 'нельзя [NO_ACCESS]: нет доступа к графику офиса у вашей роли ('
        + (acc && acc.why ? acc.why : 'нет права модуля') + ').';
    }

    const STATUS_LABELS = {
      'оф': 'в офисе', 'уд': 'удалёнка', 'об': 'на объекте', 'км': 'командировка',
      'пг': 'встреча/переговоры', 'уч': 'учёба', 'ск': 'склад', 'бн': 'больничный',
      'сс': 'за свой счёт', 'вх': 'выходной', 'отп': 'отпуск', 'нп': 'не подтверждён'
    };

    let planRows = [];
    let hourRows = [];
    try {
      if (mode !== 'hours') {
        const r = await db.query(
          `SELECT COALESCE(NULLIF(btrim(u.name),''), NULLIF(btrim(s.name),''), NULLIF(btrim(sp.fio),'')) AS name,
                  u.role, s.position, sp.status_code, sp.note, sp.work_id, w.work_title
             FROM staff_plan sp
             JOIN staff s ON s.id = sp.staff_id
             LEFT JOIN users u ON u.id = s.user_id
             LEFT JOIN works w ON w.id = sp.work_id
            WHERE sp.date = $1::date
              AND sp.status_code IS NOT NULL AND sp.status_code <> ''
            ORDER BY sp.status_code, name`, [date]
        );
        planRows = r.rows || [];
      }
      if (mode !== 'board') {
        const r = await db.query(
          `SELECT COALESCE(NULLIF(btrim(u.name),''), NULLIF(btrim(s.name),'')) AS name,
                  s.position,
                  COALESCE(oh.manual_minutes, oh.office_minutes)::int AS minutes,
                  oh.manual_minutes, oh.office_minutes, oh.first_in, oh.last_out,
                  COALESCE(NULLIF(btrim(sp.status_code),''), NULL) AS status_code
             FROM office_hours_daily oh
             JOIN staff s ON s.id = oh.staff_id
             LEFT JOIN users u ON u.id = s.user_id
             LEFT JOIN LATERAL (
               SELECT status_code FROM staff_plan p
                WHERE p.staff_id = oh.staff_id AND p.date = oh.date
                ORDER BY p.id DESC LIMIT 1
             ) sp ON true
            WHERE oh.date = $1::date
            ORDER BY name`, [date]
        );
        hourRows = r.rows || [];
      }
    } catch (e) {
      return fail('DB_QUERY', 'не удалось получить график офиса за ' + date + ': ' + (e && e.message ? e.message : 'ошибка БД'));
    }

    // Сводим по ФИО: статус из board, часы из hours.
    const byName = new Map();
    for (const x of planRows) {
      const n = String(x.name || 'Без ФИО').trim();
      const cur = byName.get(n) || { name: n, position: x.position || '', status: '', work: '' };
      cur.position = cur.position || x.position || '';
      cur.status = STATUS_LABELS[x.status_code] || x.status_code || '';
      if (x.work_title) cur.work = x.work_title;
      byName.set(n, cur);
    }
    for (const x of hourRows) {
      const n = String(x.name || 'Без ФИО').trim();
      const cur = byName.get(n) || { name: n, position: x.position || '', status: '', work: '' };
      cur.position = cur.position || x.position || '';
      if (!cur.status && x.status_code) cur.status = STATUS_LABELS[x.status_code] || x.status_code;
      cur.minutes = Number(x.minutes) || 0;
      cur.hours = Math.round((cur.minutes / 60) * 10) / 10;
      // first_in/last_out — timestamp without time zone: `pg` отдаёт Date,
      // String(Date).slice(0,5) давал «Wed D» (дефект на проде 27.12.2026).
      // hhmmWallClock берёт локальные компоненты (см. src/lib/msk.js).
      cur.in = x.first_in ? (hhmmWallClock(x.first_in) || '') : '';
      cur.out = x.last_out ? (hhmmWallClock(x.last_out) || '') : '';
      byName.set(n, cur);
    }
    const people = [...byName.values()];
    if (!people.length) {
      return JSON.stringify({
        date, count: 0,
        note: 'За ' + date + ' записей в графике офиса нет (ни статусов staff_plan, ни часов office_hours_daily). '
          + 'Посмотри соседнюю дату через get_office_schedule(date=…).',
      });
    }
    const inOffice = planRows.filter((x) => x.status_code === 'оф').length;
    const lines = people.slice(0, 60).map((p) => {
      const bits = [p.position, p.status, (p.hours != null ? p.hours + ' ч' : ''), (p.in ? p.in + '–' + p.out : ''), p.work].filter(Boolean);
      return '- ' + p.name + (bits.length ? ' — ' + bits.join(' · ') : '');
    });
    return clip(JSON.stringify({
      date, count: people.length, in_office: inOffice,
      people: people.slice(0, 60),
      text: 'За ' + date + ' в графике офиса ' + people.length + ' чел.'
        + (inOffice ? ' (в офисе — ' + inOffice + ')' : '') + ':\n' + lines.join('\n'),
      note: people.length > 60 ? 'Показаны первые 60 из ' + people.length + '. Уточни дату.' : undefined,
    }));
  },

  // ── D-580 (WP10): глубокий интернет-ресёрч ──────────────────────────────
  async web_search_multi(db, user, args) {
    const ws = require('./mimir-web-search');
    const a = args || {};
    const queries = Array.isArray(a.queries) ? a.queries : (a.query ? [a.query] : []);
    const r = await ws.searchMulti(queries, {
      maxResults: a.max_results, limit: a.limit,
      includeDomains: a.include_domains, excludeDomains: a.exclude_domains,
    });
    if (!r.ok) return fail('NO_ARG', 'не удалось: ' + (r.warning || 'нет запросов'));
    const lines = r.sources.map((s, i) => (i + 1) + '. ' + s.title + '\n   ' + s.url
      + (s.snippet ? '\n   ' + s.snippet.slice(0, 200) : ''));
    return clip(JSON.stringify({
      ok: true, queries: r.queries, count: r.sources.length,
      sources: r.sources.slice(0, 40),
      warning: r.warning || null, errors: r.errors.slice(0, 5),
      text: lines.join('\n') || 'поиск не дал ссылок',
    }));
  },

  async web_fetch(db, user, args) {
    const wf = require('./mimir-web-fetch');
    const a = args || {};
    const url = String(a.url || '').trim();
    if (!url) return fail('NO_ARG', 'не удалось: нужен url');
    const r = await wf.fetchUrl(url, { maxChars: a.max_chars });
    if (!r.ok) {
      const code = r.status === 'robots' || r.status === 'ssrf' ? 'NO_ACCESS'
        : (r.status === '404' || r.status === 'blocked' ? 'NOT_FOUND' : 'PROVIDER');
      return fail(code, 'не удалось прочитать страницу: ' + (r.error || r.status) + ' (' + url + ')');
    }
    return clip(JSON.stringify({
      ok: true, url: r.url, final_url: r.finalUrl, title: r.title, kind: r.kind,
      chars: r.chars, truncated: r.truncated, hash: r.hash,
      text: r.text, links: (r.links || []).slice(0, 20), tables: (r.tables || []).slice(0, 5),
      pdf_pages: r.pdf_pages || 0,
    }));
  },

  async start_research(db, user, args) {
    const jobs = require('./mimir-research-job');
    const a = args || {};
    const convId = Number(a.__conversationId || a.conversation_id) || 0;
    const r = await jobs.createJob(db, user, {
      topic: a.topic, conversationId: convId, timeBudgetSec: a.time_budget_sec,
      maxSources: a.max_sources, contextRef: a.__contextRef || null,
    });
    if (!r.ok) return fail('BAD_ARG', 'не удалось создать задание ресёрча: ' + r.error);
    return clip(JSON.stringify({
      ok: true, job_id: r.job.id, status: r.job.status, phase: r.job.phase,
      time_budget_sec: r.job.time_budget_sec, max_sources: r.job.max_sources,
      message: 'Глубокий ресёрч запущен в фоне. Прогресс — research_job_status(job_id). '
        + 'Следи за ним и по завершении пришли РП отчёт с источниками.',
    }));
  },

  async research_job_status(db, user, args) {
    const jobs = require('./mimir-research-job');
    const a = args || {};
    const job = await jobs.getJob(db, user, a.job_id);
    if (!job) return fail('NOT_FOUND', 'задание ресёрча #' + Number(a.job_id || 0) + ' не найдено');
    return clip(JSON.stringify({
      ok: true, id: job.id, topic: job.topic, status: job.status, phase: job.phase,
      progress: job.progress, sources_found: job.sources_found, sources_read: job.sources_read,
      sources_verified: job.sources_verified, queries_done: job.queries_done,
      report_summary: job.report_summary || null,
      report_chars: job.report_md ? String(job.report_md).length : 0,
      report_md: job.report_md ? String(job.report_md).slice(0, 20000) : null,
      error: job.error_text || null,
    }));
  },

  async cancel_research(db, user, args) {
    const jobs = require('./mimir-research-job');
    const a = args || {};
    const r = await jobs.cancelJob(db, user, a.job_id);
    if (!r.ok) return fail('NOT_FOUND', 'не удалось отменить задание: ' + r.error);
    return JSON.stringify({ ok: true, job_id: r.job_id, status: r.status, message: 'Задание ресёрча остановлено.' });
  },

  // ── D-580 (WP8): субагенты Мимира ────────────────────────────────────────
  async spawn_agent(db, user, args) {
    const sub = require('./mimir-subagents');
    const a = args || {};
    const convId = Number(a.__conversationId || a.conversation_id) || 0;
    if (!convId) return fail('NO_ARG', 'не удалось: нет conversation_id для субагента');
    const r = await sub.spawn(db, user, {
      type: a.type, goal: a.goal, instructions: a.instructions, context: a.context,
      model: a.model, allowed_tools: a.allowed_tools, turnId: a.__turnId || null,
    }, {
      conversationId: convId, runId: a.__runId || null,
      contextRef: a.__contextRef || null, log: null,
    });
    if (!r.ok) return fail('BAD_ARG', 'не удалось запустить агента: ' + r.error);
    return clip(JSON.stringify({
      ok: true, agent_id: r.id, type: r.type, status: 'running',
      message: 'Агент #' + r.id + ' запущен (' + r.type + '). Продолжай свой анализ и потом wait_agent(['
        + r.id + ']). Результат: summary/facts/sources/gaps.',
    }));
  },

  async wait_agent(db, user, args) {
    const sub = require('./mimir-subagents');
    const a = args || {};
    const ids = Array.isArray(a.ids) ? a.ids : (a.id ? [a.id] : []);
    if (!ids.length) return fail('NO_ARG', 'не удалось: нужен ids агентов');
    const convId = Number(a.__conversationId || a.conversation_id) || 0;
    const r = await sub.wait(db, ids, a.timeout_ms, convId);
    if (!r.ok) return fail('NO_ARG', 'не удалось: ' + r.error);
    return clip(JSON.stringify({ ok: true, agents: r.agents }));
  },

  async send_to_agent(db, user, args) {
    const sub = require('./mimir-subagents');
    const a = args || {};
    const r = await sub.send(db, user, a.id, a.message);
    if (!r.ok) return fail('BAD_ARG', 'не удалось: ' + r.error);
    return JSON.stringify({ ok: true, agent_id: r.id, queued: true, message: 'Уточнение передано агенту.' });
  },

  async list_agents(db, user, args) {
    const sub = require('./mimir-subagents');
    const a = args || {};
    const convId = Number(a.__conversationId || a.conversation_id) || 0;
    if (!convId) return fail('NO_ARG', 'не удалось: нет conversation_id');
    const rows = await sub.list(db, user, convId, a.limit);
    if (!rows.length) return 'Субагентов в этой беседе ещё не было.';
    return clip(rows.map((r) => '#' + r.id + ' [' + r.type + '] ' + r.status + ' — '
      + String(r.goal || '').slice(0, 100)
      + (r.facts_count ? ' · фактов ' + r.facts_count : '')
      + (r.error_text ? ' · ошибка: ' + String(r.error_text).slice(0, 100) : '')).join('\n'));
  },

  // ── D-580 (WP7): личная память пользователя ────────────────────────────
  async remember(db, user, args) {
    const mem = require('./mimir-memory');
    const a = args || {};
    const uid = Number(user && user.id) || 0;
    if (!uid) return fail('NO_ACCESS', 'нельзя: не удалось определить пользователя');
    const scope = String(a.scope || 'user').toLowerCase() === 'object'
      ? (a.__objectKey ? 'object:' + String(a.__objectKey) : 'user')
      : 'user';
    const r = await mem.remember(db, uid, {
      text: a.text, kind: a.kind, scopeKey: scope,
      sourceMessageId: a.__messageId || null,
    });
    if (!r.ok) return fail('NO_ARG', 'не удалось: ' + r.error);
    return JSON.stringify({
      ok: true, id: r.id, duplicate: !!r.duplicate,
      message: r.duplicate ? 'Уже помню этот факт' : 'Запомнил: ' + mem.cleanText(a.text).slice(0, 200),
      scope,
    });
  },

  async recall_memory(db, user, args) {
    const mem = require('./mimir-memory');
    const a = args || {};
    const uid = Number(user && user.id) || 0;
    if (!uid) return fail('NO_ACCESS', 'нельзя: не удалось определить пользователя');
    const scopeKey = String(a.scope || '').toLowerCase() === 'object' && a.__objectKey
      ? 'object:' + String(a.__objectKey) : undefined;
    const rows = await mem.recall(db, uid, a.query, { scopeKey });
    if (!rows.length) return 'В памяти по этому запросу ничего нет.';
    return clip(rows.map((r) => '#' + r.id + ' [' + r.kind + (r.scope_key && r.scope_key !== 'user' ? ' · ' + r.scope_key : '') + '] '
      + r.text).join('\n'));
  },

  async forget(db, user, args) {
    const mem = require('./mimir-memory');
    const a = args || {};
    const uid = Number(user && user.id) || 0;
    if (!uid) return fail('NO_ACCESS', 'нельзя: не удалось определить пользователя');
    const r = await mem.forget(db, uid, a.memory_id);
    if (!r.ok) return r.notFound ? fail('NOT_FOUND', 'не найдено: ' + r.error) : fail('DB_QUERY', 'не удалось: ' + r.error);
    return 'Забыл запись #' + Number(a.memory_id) + '.';
  },

  /**
   * D-580 (WP2-2.3): проверка арифметики в целых копейках.
   * Модель регулярно ошибается в суммах (200 051 при слагаемых 210 051),
   * считает накладные не от той базы и путает 15%/5%/12%. Инструмент — не
   * write, считает по единой формуле tender-cost-formula.js.
   */
  async calc_check(db, user, args) {
    const f = require('./tender-cost-formula');
    const a = args || {};
    const mode = String(a.mode || '').trim();
    const out = (obj) => JSON.stringify(obj);

    if (mode === 'tender') {
      const r = f.computeTenderCost({
        blocks: a.blocks || {},
        settings: a.settings || {},
        markup_multiplier: a.markup_multiplier,
      });
      return out({ ok: true, mode: 'tender', ...r });
    }

    if (mode === 'items') {
      const items = Array.isArray(a.items) ? a.items : [];
      if (!items.length) return fail('NO_ARG', 'не удалось: для mode=items нужен непустой массив items [{qty, price}]');
      let total = 0;
      const rows = [];
      let issues = 0;
      for (const it of items) {
        const qty = Number(it && it.qty);
        const price = Number(it && it.price);
        const claimed = (it && it.sum != null) ? Number(it.sum) : (it && it.amount != null ? Number(it.amount) : null);
        if (!Number.isFinite(qty) || !Number.isFinite(price)) {
          rows.push({ name: (it && it.name) || '', error: 'qty/price не числа' });
          issues++;
          continue;
        }
        const sumC = Math.round(qty * f.cents(price));
        total += sumC;
        const okRow = claimed == null || Math.abs(sumC - f.cents(claimed)) < 1;
        if (!okRow) issues++;
        rows.push({
          name: (it && it.name) || '', qty, price,
          sum: f.rub(sumC),
          ...(claimed != null ? { claimed: claimed, match: okRow, diff: f.rub(sumC - f.cents(claimed)) } : {}),
        });
      }
      const expected = a.expected != null ? Number(a.expected) : null;
      const totalRub = f.rub(total);
      const match = expected == null ? null : Math.abs(total - f.cents(expected)) < 1;
      return out({
        ok: issues === 0 && (match !== false),
        mode: 'items', rows, total: totalRub,
        ...(expected != null ? { expected, match, diff: f.rub(total - f.cents(expected)) } : {}),
        issues,
      });
    }

    if (mode === 'expr') {
      const raw = String(a.expr || '').trim();
      if (!raw) return fail('NO_ARG', 'не удалось: для mode=expr нужна строка expr');
      // Безопасный разбор выражений: только числа, + - * / ( ) и проценты «N% от X».
      const calcOne = (line) => {
        // «210 051» — разряды пробелом: склеиваем пробелы ВНУТРИ числа
        // (210 051 → 210051), иначе выражение «210 051 + 15 000» непарсится.
        const s = String(line || '').trim().replace(/[,.](?=\d)/g, '.').replace(/(\d)\s+(?=\d)/g, '$1').replace(/\s+/g, ' ');
        if (!s) return null;
        // Форма «X = выражение» или «выражение = X» — проверяем равенство.
        let expr = s;
        let claimed = null;
        const eq = s.match(/^(.+?)\s*=\s*(.+)$/);
        if (eq) {
          const left = eq[1].trim(); const right = eq[2].trim();
          const leftHasOp = /[+\-*/()%]/.test(left.replace(/^\s*-?\d+(\.\d+)?\s*$/, ''));
          const rightHasOp = /[+\-*/()%]/.test(right.replace(/^\s*-?\d+(\.\d+)?\s*$/, ''));
          if (leftHasOp && !rightHasOp) { expr = left; claimed = right; }
          else if (rightHasOp && !leftHasOp) { expr = right; claimed = left; }
          else { expr = right; claimed = left; }
        }
        // «10% от 5000» → (5000*10/100)
        expr = expr.replace(/(\d+(?:\.\d+)?)\s*%\s*от\s*(\d+(?:\.\d+)?)/giu, '(($2)*($1)/100)');
        if (!/^[0-9+\-*/().\s]+$/.test(expr)) {
          return { line: s, error: 'недопустимые символы в выражении (только числа и + - * / ( ))' };
        }
        let val;
        try {
          // eslint-disable-next-line no-new-func
          val = Function('"use strict"; return (' + expr + ');')();
        } catch (e) {
          return { line: s, error: 'выражение не посчитано: ' + e.message };
        }
        if (!Number.isFinite(val)) return { line: s, error: 'результат не число' };
        const vc = f.cents(val);
        const row = { line: s, expr, value: f.rub(vc) };
        if (claimed != null && /^-?\d+(\.\d+)?$/.test(String(claimed).replace(/\s+/g, ''))) {
          const cc = f.cents(Number(String(claimed).replace(/\s+/g, '')));
          row.claimed = f.rub(cc);
          row.match = Math.abs(vc - cc) < 1;
          if (!row.match) row.diff = f.rub(vc - cc);
        }
        return row;
      };
      const lines = raw.split(/[;\n]+/).map((x) => x.trim()).filter(Boolean);
      const rows = lines.map(calcOne).filter(Boolean);
      let ok = rows.every((r) => !r.error && r.match !== false);
      let expected = a.expected != null ? Number(a.expected) : null;
      let expectedMatch = null;
      if (expected != null && rows.length === 1 && rows[0].value != null) {
        expectedMatch = Math.abs(f.cents(rows[0].value) - f.cents(expected)) < 1;
        if (!expectedMatch) ok = false;
      }
      return out({
        ok, mode: 'expr', rows,
        ...(expected != null && rows.length === 1 ? { expected, match: expectedMatch, diff: f.rub(f.cents(rows[0].value) - f.cents(expected)) } : {}),
      });
    }

    return fail('NO_ARG', 'не удалось: mode должен быть tender, items или expr');
  },

  // ═════════════════════════════════════════════════════════════════════════
  // ОБЩАЯ ПАПКА ОФИСА (17.12.2026)
  // ═════════════════════════════════════════════════════════════════════════
  // \\192.168.22.10\WorkFolder. Доступна всем рабочим ролям: чтение, запись,
  // правка. Логика — в shared-drive-ops.js (листинг через SMB-мост, поиск по
  // индексу V569, запись/правка через тот же jail, что у роутов).
  async list_shared_drive(db, user, args) {
    const driveFs = require('./shared-drive-fs');
    if (!driveFs.canAccessRole(user && user.role)) {
      return fail('NO_ACCESS', 'нельзя: общая папка недоступна для роли '
        + String((user && user.role) || 'без роли'));
    }
    const ops = require('./shared-drive-ops');
    const a = args || {};
    const q = String(a.query || a.q || '').trim();
    if (q) return ops.search(db, a);
    return ops.list(a);
  },

  async write_shared_file(db, user, args) {
    const ops = require('./shared-drive-ops');
    return ops.writeFile(user, args);
  },

  async edit_shared_file(db, user, args) {
    const a = args || {};
    // ── Правка xlsx из карточки/чата (27.12.2026) ─────────────────────────
    // Файл в uploads/ не перезаписываем: копируем в рабочую папку агента,
    // правим копию (cells/range/cell+replace, стили/формулы сохраняются) и
    // отдаём её в ленту через тот же контракт, что write_agent_file.
    if (String(a.source || '').toLowerCase() === 'upload_path') {
      return editUploadedXlsx(db, user, a);
    }
    const ops = require('./shared-drive-ops');
    return ops.editFile(user, a);
  },

  // ── ФСНБ / ФГИС ЦС (27.12.2026): read-only через python3-прослойку ───────
  async fsnb_lookup(db, user, args) {
    const fsnb = require('./mimir-fsnb');
    const a = args || {};
    const action = String(a.action || '').trim();
    if (!['search', 'rate_get', 'resolve', 'composition', 'bases'].includes(action)) {
      return fail('NO_ARG', 'не удалось: action должен быть search | rate_get | resolve | composition | bases');
    }
    const r = await fsnb.runBridge(action, {
      query: a.query, work_code: a.work_code || a.code, base_type: a.base_type, limit: a.limit
    });
    // Отказ прослойки отдаём как JSON {ok:false,error}: модель видит подсказку
    // («норма не найдена — ищи по наименованию»), а не плоскую строку.
    if (!r || !r.ok) return clip(JSON.stringify({ ok: false, action, error: String((r && r.error) || 'ФСНБ не ответила').slice(0, 400) }));
    return clip(JSON.stringify(r));
  },

  async fsnb_index_get(db, user, args) {
    const fsnb = require('./mimir-fsnb');
    const a = args || {};
    const action = String(a.action || '').trim();
    if (action === 'meta') {
      const r = await fsnb.runBridge('index_meta', {});
      if (!r || !r.ok) return clip(JSON.stringify({ ok: false, action, error: String((r && r.error) || 'индексы ФГИС ЦС не ответили').slice(0, 400) }));
      return clip(JSON.stringify(r));
    }
    if (action !== 'indices') {
      return fail('NO_ARG', 'не удалось: action должен быть meta | indices');
    }
    const r = await fsnb.runBridge('index_get', {
      price_zone_id: a.price_zone_id, period_id: a.period_id, group_number: a.group_number,
      resource_code: a.resource_code, query: a.query, limit: a.limit
    });
    if (!r || !r.ok) return clip(JSON.stringify({ ok: false, action, error: String((r && r.error) || 'индексы ФГИС ЦС не ответили').slice(0, 400) }));
    return clip(JSON.stringify(r));
  }
};

// ═══════════════════════════════════════════════════════════════════════════
// ПУБЛИЧНЫЙ API
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Определения инструментов для `aiProvider.stream({ tools })`.
 * Копия, а не ссылка: вызывающий код не должен уметь испортить схему.
 * @returns {Array<object>}
 */
function getToolDefinitions() {
  return JSON.parse(JSON.stringify(DEFS));
}

/**
 * Инструменты, которым объект не нужен: проверять у них нечего.
 *
 * `web_search` ходит в интернет по формулировке РП, `describe_schema` читает
 * `information_schema` — ни один не принимает `tender_id`/`pre_tender_id`/
 * `session_uid`, поэтому `assertObjectAccess` для них всегда «свой».
 * Список явный, а не «если нет аргументов — пропускаем»: инструмент, у
 * которого аргумент забыли, не должен молча пройти мимо проверки.
 */
const OBJECT_FREE_TOOLS = new Set(['web_search', 'describe_schema', 'show_preview', 'search_files', 'read_contract',
  'list_shared_drive', 'write_shared_file', 'edit_shared_file',
  'research_plan', 'research_note', 'research_status', 'research_finish', 'load_skill',
  'calc_check', 'search_employees', 'get_employee', 'get_user_activity', 'get_office_schedule',
  'fsnb_lookup', 'fsnb_index_get',
  'remember', 'recall_memory', 'forget',
  'web_search_multi', 'web_fetch', 'start_research', 'research_job_status', 'cancel_research',
  'spawn_agent', 'wait_agent', 'send_to_agent', 'list_agents']);

/**
 * D-580 (20.12.2026): инструменты, для которых сервер ВПРАВЕ подставить
 * `session_uid` из доверенного контекста беседы (`ctx.chain.session_uid`),
 * если модель не указала его сама.
 *
 * Зачем: в чате по тендеру/заявке РП уже открыл карточку, сессия просчёта
 * известна серверу (`ctx.chain.session_uid`), но модель регулярно забывает
 * передать `session_uid` в write-инструменты (run 440 — единственная ошибка
 * недели, `set_positions` без uid). Просить модель угадывать uid — неверно:
 * доверенный источник — контекст беседы, а не аргументы модели.
 *
 * Правила:
 *  - подставляем ТОЛЬКО если модель не передала `session_uid` и не указала
 *    другой объект (`tender_id`/`pre_tender_id`/`work_id`) в аргументах;
 *  - для инструментов, где автофолбэк опасен (удаление/сброс/откат), —
 *    запрещён: лучше честный NO_ARG/вопрос, чем удалить не ту сессию;
 *  - автосоздание сессии — только у `run_analysis`/`create_analysis_session`
 *    (они сами умеют создавать); для остальных без сессии — честный NOT_FOUND
 *    с подсказкой.
 */
const SESSION_FALLBACK_TOOLS = new Set([
  'patch_position', 'patch_positions', 'run_calc', 'edit_finance',
  'add_position', 'delete_position', 'set_positions', 'answer_gap',
  'edit_mtr', 'edit_plan', 'edit_estimate', 'remove_mtr',
  'finalize_calc', 'approve_all', 'apply_expert_norm',
  'request_docs', 'cancel_analysis', 'save_to_card', 'verify_card_write',
  'make_excel', 'make_report', 'edit_crew', 'edit_visits', 'refine_file',
  'get_analysis', 'get_smeta', 'preview_tkp', 'preview_calc', 'expert_norms',
  'diff_customer_xlsx',
]);

/** Инструменты, где фолбэк session_uid ЗАПРЕЩЁН (необратимые/разрушительные). */
const SESSION_NO_FALLBACK_TOOLS = new Set([
  'delete_session', 'reset_stage', 'undo_last', 'delete_positions',
]);

/** Инструменты, которые сами умеют создать сессию по объекту. */
const SESSION_CREATE_TOOLS = new Set(['run_analysis', 'create_analysis_session']);

/**
 * Доверенный `session_uid` из контекста беседы или поиск существующей
 * сессии по объекту (для write-инструментов). Возвращает:
 *   { uid, source: 'context'|'lookup'|null, error?, notFound? }
 */
async function resolveSessionUidForTool(db, user, tool, args, contextRef) {
  const a = args || {};
  const explicit = String(a.session_uid || '').trim();
  if (explicit) return { uid: explicit, source: 'explicit' };
  if (!SESSION_FALLBACK_TOOLS.has(tool) || SESSION_NO_FALLBACK_TOOLS.has(tool)) {
    return { uid: null, source: null };
  }
  // Модель указала ДРУГОЙ объект — не подменяем его сессией из контекста:
  // иначе write ушёл бы не в тот тендер.
  const argTender = Number(a.tender_id) || 0;
  const argPre = Number(a.pre_tender_id) || 0;
  const argWork = Number(a.work_id) || 0;
  const ctxHasOther = contextRef && (Number(contextRef.tender_id) || Number(contextRef.pre_tender_id) || Number(contextRef.work_id));
  if (argTender || argPre || argWork) {
    // Если аргумент совпадает с контекстом — можно подставить uid контекста.
    const sameAsCtx = contextRef && (
      (argTender && Number(contextRef.tender_id) === argTender)
      || (argPre && Number(contextRef.pre_tender_id) === argPre)
      || (argWork && Number(contextRef.work_id) === argWork)
    );
    if (!sameAsCtx) return { uid: null, source: null };
  } else if (!ctxHasOther) {
    return { uid: null, source: null };
  }
  // 1) Доверенный uid из цепочки беседы.
  const ctxUid = contextRef && String(contextRef.session_uid || '').trim();
  if (ctxUid) return { uid: ctxUid, source: 'context' };
  // 2) Ищем существующую сессию по объекту (без автосоздания).
  const found = await sessionForArgs(db, a.tender_id || a.pre_tender_id || a.work_id
    ? a : { tender_id: a.tender_id || (contextRef && contextRef.tender_id), pre_tender_id: a.pre_tender_id || (contextRef && contextRef.pre_tender_id), work_id: a.work_id || (contextRef && contextRef.work_id) }, user).catch(() => null);
  if (found && found.ok && found.sess) return { uid: found.sess.session_uid, source: 'lookup' };
  return { uid: null, source: null };
}

async function executeTool(db, user, name, args, opts) {
  const tool = String(name || '').trim();
  if (!tool) return fail('NO_ARG', 'не удалось: не указано имя инструмента');

  // ── Контекст сервера для инструментов, которым нужен HTTP-слой ─────────
  //
  // ДЕФЕКТ (найден по логам 01.12.2026): `send_letter` с `send_email:true`
  // пытался взять сервер как `db.__fastify`, а это свойство НИГДЕ не
  // присваивается (`grep -rn '__fastify' src/` даёт одно совпадение — само
  // это чтение). Из-за этого `server` всегда был null, ветка отправки
  // недостижима целиком, и на проде 5 писем из 6 остались черновиками с
  // текстом «Автоотправка недоступна в этом режиме».
  //
  // Теперь сервер и токен передаются явным аргументом из роута чата.
  // Это не меняет поведение инструментов, которые их не используют.
  const runtime = (opts && typeof opts === 'object') ? opts : null;
  if (runtime) {
    if (runtime.fastify) args = Object.assign({}, args || {}, { __fastify: runtime.fastify });
    if (runtime.token) args = Object.assign({}, args || {}, { __token: runtime.token });
    // ── Прогресс долгого чтения (17.12.2026) ────────────────────────────
    // Колбэк `onProgress` из цикла чата (SSE-событие `progress`): OCR скана
    // идёт минутами, РП должен видеть «стр. N из M». Колбэк не сериализуется
    // в модель — он живёт только в этом вызове executeTool.
    if (typeof runtime.onProgress === 'function') {
      args = Object.assign({}, args || {}, { __onProgress: runtime.onProgress });
    }
  }

  // ── Кто вызвал — для доступа к файлам чата (05.12.2026) ────────────────
  // `analyze_form` / `fill_form` должны принимать файл, который РП прислал в
  // чат: он лежит в `agent_files/<uid>/`. Без id пользователя инструмент не
  // может отличить свою папку от чужой, поэтому подкладываем id из
  // проверенного `user`, а не из аргументов модели.
  args = Object.assign({}, args || {}, { __userId: Number(user && user.id) || 0 });

  // ── Беседа Мимира — для каталога файлов (15.12.2026) ─────────────────────
  // `search_files` ищет по файлам БЕСЕДЫ, а не объекта. Модель не должна
  // угадывать conversation_id (и не сможет его подделать): роут кладёт его
  // сам, как id пользователя выше.
  if (runtime && (runtime.conversationId || runtime.conversation_id)) {
    args = Object.assign({}, args, {
      __conversationId: Number(runtime.conversationId || runtime.conversation_id) || 0
    });
  }

  // ── D-580 (WP7): ключ объекта для памяти (scope=object) ──────────────────
  if (runtime && runtime.contextRef && runtime.contextRef.objectKey) {
    args = Object.assign({}, args, { __objectKey: String(runtime.contextRef.objectKey) });
  }
  // ── D-580 (WP8/WP10): контекст для субагентов/ресёрча ────────────────────
  if (runtime && runtime.contextRef) {
    args = Object.assign({}, args, { __contextRef: runtime.contextRef });
  }
  if (runtime && runtime.runId) {
    args = Object.assign({}, args, { __runId: Number(runtime.runId) || null });
  }

  // ── D-580: серверный фолбэк session_uid из доверенного контекста ───────
  // Модель забывает uid (26 write-инструментов требуют его в аргументах).
  // Берём uid из ctx.chain (передан роутом как opts.contextRef) или ищем
  // существующую сессию по объекту; для разрушительных инструментов фолбэк
  // запрещён; если сессии нет — не вызываем хендлер, отдаём NOT_FOUND с
  // понятной подсказкой (а не «нужен session_uid»).
  if (SESSION_FALLBACK_TOOLS.has(tool) || SESSION_NO_FALLBACK_TOOLS.has(tool)) {
    const argsHasUid = String((args || {}).session_uid || '').trim();
    if (!argsHasUid && !SESSION_NO_FALLBACK_TOOLS.has(tool)) {
      const resolved = await resolveSessionUidForTool(db, user, tool, args, runtime && runtime.contextRef);
      if (resolved && resolved.uid) {
        args = Object.assign({}, args || {}, { session_uid: resolved.uid });
      } else if (!SESSION_CREATE_TOOLS.has(tool)) {
        // Сессии по объекту нет — и это НЕ инструмент создания. Не даём
        // хендлеру сказать «нужен session_uid»: модель уйдёт в цикл повторов.
        const cr = runtime && runtime.contextRef;
        // Объект берём ИЗ АРГУМЕНТОВ, если модель его указала (она могла
        // указать tender_id, отличный от беседы), иначе из контекста чата.
        const objTender = Number((args || {}).tender_id) || (cr && cr.tender_id);
        const objPre = Number((args || {}).pre_tender_id) || (cr && cr.pre_tender_id);
        const objWork = Number((args || {}).work_id) || (cr && cr.work_id);
        const objDesc = objPre ? 'заявке #' + objPre
          : objTender ? 'тендеру #' + objTender
            : objWork ? 'работе #' + objWork : null;
        if (objDesc) {
          return clip(fail('NOT_FOUND',
            'по ' + objDesc + ' сессии разбора ещё нет — вызови create_analysis_session (или run_analysis), затем повтори',
            hintForCode('NOT_FOUND')));
        }
      }
    }
  }

  // ── Честный отказ для нереализованных write-инструментов (F-3) ─────────
  // Ветка оставлена как страховка: сейчас `NOT_IMPLEMENTED_WRITE_TOOLS` пуст
  // (все девять write-инструментов имеют конвейер), но если новый инструмент
  // появится в WRITE_TOOLS без реализации, он обязан ответить ЧЕСТНО, а не
  // «требует подтверждения» — иначе `/confirm` напишет «Подтверждено» о
  // пустоте. Именно этот дефект и разбирался 18.11.2026.
  if (NOT_IMPLEMENTED_WRITE_TOOLS.has(tool)) {
    return clip(JSON.stringify({
      status: 'not_implemented',
      tool,
      message: 'Не реализовано в этой версии — сделайте вручную в карточке'
    }));
  }

  // Запись без исполнения — только заявка. Ветка тоже страховочная: сейчас
  // все write-инструменты реализованы. Оставлена, чтобы новый инструмент,
  // добавленный в WRITE_TOOLS, но ещё без конвейера, не менял данные молча.
  if (WRITE_TOOLS.has(tool) && !IMPLEMENTED_WRITE_TOOLS.has(tool)) {
    return clip(JSON.stringify({
      status: 'requires_confirm',
      tool,
      args: args || {},
      message: 'Требует подтверждения РП'
    }));
  }

  const handler = HANDLERS[tool];
  if (!handler) return fail('BAD_ARG', 'инструмент «' + tool + '» не поддерживается', 'проверь имя в TOOL_NAMES');

  // ── Права на ОБЪЕКТ из аргументов (F-4, 18.11.2026) ─────────────────────
  // Стоит ПЕРЕД хендлером и для чтения, и для записи: id объекта приходит от
  // модели, а не от роута, поэтому без этой проверки прямой вызов инструмента
  // отдавал документы и смету чужого тендера. Исключения — инструменты, у
  // которых объекта нет вовсе: веб-поиск и описание схемы.
  if (!OBJECT_FREE_TOOLS.has(tool)) {
    let access;
    try {
      access = await assertObjectAccess(db, user, args);
    } catch (e) {
      // Сбой проверки закрывает доступ: «не проверили» ≠ «разрешено».
      // Раньше здесь был голый текст — теперь код, чтобы сбой проверки прав
      // не путали с отказом по правам.
      return clip(fail('DB_QUERY', 'не удалось проверить доступ — '
        + (e && e.message ? e.message : 'ошибка БД'), hintForCode('DB_QUERY')));
    }
    if (!access.ok) {
      // «не найдено» и «нет доступа» — разные ответы для модели. Первый
      // разрешает сказать «такого объекта нет», второй запрещает выдумывать
      // данные и требует честного отказа.
      return clip(access.notFound
        ? 'не найдено [NOT_FOUND]: ' + access.error + ' | ' + hintForCode('NOT_FOUND')
        : 'нельзя [NO_ACCESS]: ' + access.error + ' | ' + hintForCode('NO_ACCESS'));
    }
  }

  try {
    // ── Откатываемость записи — контекстом, а не 21 правкой (05.12.2026) ──
    // Снимок состояния нужен для «верни как было». Раньше флаг приходилось
    // протаскивать в каждый вызов `saveStage`; теперь контекст ставится один
    // раз здесь, и любая запись внутри хендлера получает снимок.
    //
    // Не откатываем: сам откат (иначе снимал бы свой же снимок) и правку
    // чек-листа (она пишет в другую таблицу — снимок `stage_state` для неё
    // вреден: откат снёс бы предыдущую правку, не тронув эту).
    const undoCapable = WRITE_TOOLS.has(tool)
      && tool !== 'undo_last'
      && tool !== 'set_checklist_answer'
      && tool !== 'clear_checklist_answer';
    const stageSvc = require('./mimir-tender-stages');
    const runHandler = () => handler(db, user, args || {});
    const out = undoCapable
      ? await stageSvc.withUndoScope({ by: Number(user && user.id) || null }, runHandler)
      : await runHandler();

    if (out == null) return 'не найдено';
    // ── JSON-ответы не обрезаем (дефект 01.12.2026) ─────────────────────
    // `read_file mode=pages` отдаёт {mode:'pages', pages:[{base64}]}. Общий
    // clip на 3000 символов рвал base64 посреди строки: JSON становился
    // невалидным, `extractPagesForVision` в роуте возвращал null, и скан
    // молча не появлялся в чате — ровно та жалоба «нажимаю, ничего нет».
    // Размер таких ответов уже ограничен своим потолком (MAX_IMAGE_BASE64
    // на страницу, MAX_PAGES страниц, MAX_IMAGE_BASE64 × 10 ≈ 15 МБ в
    // бюджете vision роута), поэтому второй лимит здесь только вредит.
    const asText = String(out);
    if (asText.charAt(0) === '{' || asText.charAt(0) === '[') {
      // Валидный JSON отдаём целиком. Битый — режем как текст: держать
      // мегабайты мусора в контексте модели смысла нет.
      try {
        JSON.parse(asText);
        return asText;
      } catch (_) { /* не JSON — обычный ответ, идёт в clip ниже */ }
    }
    // ── Единый формат для СТАРЫХ отказов (01.12.2026) ───────────────────
    // В инструментах 330 мест вида `return 'не удалось: …'` — переписывать
    // их вручную значит править смысл 330 раз и гарантированно где-то
    // ошибиться. Поэтому нормализуем на выходе: если отказ уже с кодом —
    // не трогаем, если без — ставим код по тексту причины.
    //
    // Код определяется по формулировке: «нужен/укажи» → NO_ARG, «не найден»
    // → NOT_FOUND, «нет доступа/нельзя» → NO_ACCESS, «не собран/шаблон» →
    // TEMPLATE/CONVERTER и так далее. Так у каждого отказа появляется
    // машиночитаемый признак, по которому легко найти место в коде.
    // crm_call сам режет ответ до MIMIR_CRM_MAX_CHARS (60 тыс.), а здесь
    // повторный clip до 12 тыс. резал длинные справочники (например,
    // /api/permits/types — 34 КБ). Для crm_call даём MAX_DOC_OUT.
    const clipLimit = tool === 'crm_call' ? MAX_DOC_OUT : MAX_LIST_OUT;
    return clip(normalizeToolOutput(String(out)), clipLimit);
  } catch (e) {
    // ── Единый формат ошибки (01.12.2026) ───────────────────────────────
    // Требование заказчика: «ошибка должна быть понятная и с кодом, чтобы
    // легко починить и найти, что сломано». Раньше здесь был голый
    // `не удалось: <сообщение>`, и по нему нельзя было отличить отказ БД от
    // отсутствия данных: классы проблем выглядели одинаково.
    //
    // Теперь: `не удалось [КОД]: что случилось | что сделать`.
    // Код ставится по типу исключения (DB_SCHEMA, DB_QUERY, FILE_IO, …).
    // Плюс имя инструмента — по нему сразу видно, где искать.
    const terr = require('./tool-error');
    const code = terr.codeFromError(e);
    const detail = (e && e.message ? e.message : 'неизвестная ошибка')
      + ' (инструмент: ' + tool + ')';
    // ── D-580 (WP2-2.4): DB_SCHEMA для query_data/export_query_xlsx ──────
    // 15 из 21 ошибок недели — DB_SCHEMA (несуществующая колонка/таблица).
    // Модель после такой ошибки вызывала describe_schema заново и всё равно
    // ошибалась. Возвращаем РЕАЛЬНЫЕ колонки таблиц из SQL (только тех,
    // что разрешены роли!) и короткую подсказку — модель исправляется с
    // первого раза, без повторного describe_schema.
    let schemaHint = '';
    if (code === 'DB_SCHEMA' && (tool === 'query_data' || tool === 'export_query_xlsx')) {
      try {
        const ms = String((e && e.message) || '');
        const sqlArg = String((args && args.sql) || '');
        const mimirSchema = require('./mimir-schema');
        const tables = mimirSchema.extractTableNames(sqlArg).slice(0, 6);
        const cols = await columnsHintForTables(db, user, tables, mimirSchema);
        const colMatch = ms.match(/column\s+["']?([a-z0-9_.]+)["']?\s+does not exist/i);
        const tblMatch = ms.match(/relation\s+["']?([a-z0-9_.]+)["']?\s+does not exist/i);
        const parts = [];
        if (tblMatch) parts.push('Таблицы «' + tblMatch[1] + '» нет. ');
        if (colMatch) parts.push('Колонки «' + colMatch[1] + '» нет. ');
        if (cols) parts.push('\nРеальные колонки (только разрешённые вашей роли):\n' + cols);
        parts.push('\nИсправь SQL по этим колонкам и повтори query_data; describe_schema заново не нужен.');
        schemaHint = '\n' + parts.join('');
      } catch (_) { /* подсказка не критична */ }
    }
    if (!schemaHint && tool === 'describe_schema') {
      // describe_schema сам кинул ошибку — просто общая подсказка.
      schemaHint = '';
    }
    return clip(terr.fromError({ message: detail }, hintForCode(code)) + schemaHint);
  }
}

/**
 * D-580 (WP2-2.4): реальные колонки таблиц для подсказки при DB_SCHEMA.
 * Только таблицы, разрешённые роли (tableAllowedForRole); чужие не
 * раскрываем — иначе ошибка схемы стала бы способом разведать структуру
 * чужих таблиц.
 */
async function columnsHintForTables(db, user, tables, mimirSchema) {
  if (!Array.isArray(tables) || !tables.length) return '';
  const role = String((user && user.role) || '');
  const out = [];
  for (const t of tables) {
    let allowed = false;
    try {
      const acc = await mimirSchema.tableAllowedForRole(db, user, t);
      allowed = !!(acc && acc.ok);
    } catch (_) { allowed = false; }
    if (!allowed) continue;
    try {
      const r = await db.query(
        `SELECT column_name, data_type
           FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1
          ORDER BY ordinal_position LIMIT 80`,
        [t]
      );
      if (r.rows && r.rows.length) {
        out.push(t + ': ' + r.rows.map((x) => x.column_name + ' ' + x.data_type).join(', '));
      }
    } catch (_) { /* нет доступа к information_schema — пропускаем */ }
  }
  return out.join('\n');
}

/**
 * Подсказка «что сделать» по коду ошибки.
 *
 * Не общая фраза «обратитесь к администратору», а конкретный следующий шаг:
 * именно это заказчик и просил — чтобы по ошибке было понятно, где сломано.
 */
function hintForCode(code) {
  switch (code) {
    case 'DB_SCHEMA': return 'имя таблицы или колонки не совпало со схемой — проверь describe_schema';
    case 'DB_QUERY': return 'SQL не выполнился — проверь имена колонок и типы в describe_schema';
    case 'BAD_ARG': return 'аргумент пришёл неверного вида — проверь тип (число/строка/массив); jsonb_array_elements требует массив: проверь jsonb_typeof(...) = \'array\'';
    case 'NOT_FOUND': return 'объекта нет в базе — проверь id через list_documents / get_history';
    case 'FILE_IO': return 'файл не записался — проверь права на uploads/ и свободное место';
    case 'CONVERTER': return 'документ не собрался — проверь шаблон в templates/ и libreoffice';
    case 'TEMPLATE': return 'шаблон отсутствует или битый — сверь templates/ с git';
    case 'PROVIDER': return 'внешний сервис не ответил — повтори позже, проверь ключ в настройках';
    case 'LIMIT': return 'лимит исчерпан — уменьши объём или подожди сброса';
    case 'CONFLICT': return 'состояние не позволяет — обнови данные и повтори';
    case 'NO_ACCESS': return 'нет прав на объект — обратись к владельцу или руководителю';
    case 'NO_DATA': return 'нет данных для операции — заполни справочник/профиль или передай значения';
    default: return 'это дефект инструмента — сообщи разработчику, приложи текст ошибки';
  }
}

module.exports = {
  getToolDefinitions,
  executeTool,
  HANDLERS,
  // Чистые хелперы пагинации (15.12.2026) — для теста полноты данных:
  // проверяется боевая функция, а не копия логики в тесте.
  sliceWithCursor,
  // Решение «нужно ли подтверждение» для crm_call (15.12.2026): GET не
  // спрашивает, запись спрашивает. Тест проверяет оба случая.
  isWriteCall,
  clip,
  safeUploadPath,
  assertFilePathAccess,
  filePayload,
  TOOL_NAMES: DEFS.map((x) => x.function.name),
  WRITE_TOOLS,
  IMPLEMENTED_WRITE_TOOLS,
  NOT_IMPLEMENTED_WRITE_TOOLS,
  // D-580: для юнит-теста серверного резолва session_uid.
  __resolveSessionUidForTool: resolveSessionUidForTool,
  SESSION_FALLBACK_TOOLS,
  SESSION_NO_FALLBACK_TOOLS,
  // Для тестов прав отчётов (01.12.2026): фильтр строк по области видимости.
  __scopeReportRows: scopeReportRows,
  // Для теста «файл приходит в чат без объекта» (02.12.2026).
  __attachChangedAgentFile: attachChangedAgentFile,
  // Для живого write-теста на клоне (16.12.2026): close_analysis и read_contract
  // вызываются напрямую, минуя агентский цикл и подтверждение.
  __close_analysis: (db, user, args) => HANDLERS.close_analysis(db, user, args),
  __read_contract: (db, user, args) => HANDLERS.read_contract(db, user, args)
};

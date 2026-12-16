'use strict';
/**
 * form-filler.js — заполнение ВНЕШНИХ форм заказчика (Word/Excel).
 * ═══════════════════════════════════════════════════════════════════════════
 * Задача этапа 0ц: РП присылает форму заявки на участие (docx/xlsx), агент
 * подставляет данные тендера и наши реквизиты, кладёт файл в карточку.
 *
 * ── Два способа записи, оба без потери вёрстки ───────────────────────────
 * 1. DOCX с плейсхолдерами `{company.inn}` / `{customer_name}` — docxtemplater:
 *    он рендерит XML целиком, стили шаблона остаются нетронутыми.
 * 2. DOCX/лист без плейсхолдеров — поиск «подпись: ______» и замена ТОЛЬКО
 *    символов подчёркивания внутри `<w:t>`. Абзац, шрифт, отступы не меняются.
 * 3. XLSX — значение пишется в ячейку справа от подписи (или в ячейку после
 *    двоеточия). Пишем `.value`, стиль ячейки не трогаем: ExcelJS сохраняет
 *    заливку, границы и выравнивание при load→write.
 *
 * ── Чего модуль НЕ делает ────────────────────────────────────────────────
 * • Не выдумывает значения. Нет данных — поле остаётся пустым, а в `warnings`
 *   пишется причина. «ООО Ромашка» в заявке заказчику недопустима.
 * • Не перезаписывает заполненное. Ячейка с настоящим текстом не трогается.
 * • Не берётся за бинарные .doc/.xls: их формат не OOXML, правка вслепую
 *   испортит файл. Честный отказ с просьбой сохранить как .docx/.xlsx.
 *
 * ── Проверка «стили целы» ────────────────────────────────────────────────
 * `verifyXlsxStyles` и `verifyDocx` перечитывают готовый буфер и сравнивают
 * стили/структуру с исходником. Слово «сохранил стили» без этой проверки —
 * не доказательство (дисциплина CLAUDE.md: FIXED ≠ VERIFIED).
 * ═══════════════════════════════════════════════════════════════════════════
 */

const path = require('path');
const fieldMap = require('./form-field-map');

/** Потолок файла: 20 МБ. Больше — это не форма заявки, а скан архива. */
const MAX_BYTES = 20 * 1024 * 1024;

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Расширение → вид формы. Пусто — тип не поддержан. */
function kindOf(ext, name) {
  const e = String(ext || path.extname(String(name || '')) || '').toLowerCase();
  if (e === '.docx') return 'docx';
  if (e === '.xlsx') return 'xlsx';
  // .xlsm — книга с МАКРОСАМИ. ExcelJS пишет только OOXML без vbaProject.bin:
  // после `xlsx.writeBuffer()` макросы исчезают, а файл заказчика молча
  // портится (дефект D4 аудита). Заполнять такие книги нельзя — только
  // честный отказ с просьбой сохранить как .xlsx.
  if (e === '.xlsm') return 'xlsm';
  if (e === '.doc') return 'doc';
  if (e === '.xls') return 'xls';
  return '';
}

/** Бинарные форматы Word/Excel: без конвертации править нельзя. */
const BINARY_REFUSAL = 'формат .doc/.xls не поддерживается — откройте файл и сохраните '
  + 'как .docx (Word) или .xlsx (Excel), затем повторите';

/** Книга с макросами: запись уничтожит vbaProject.bin. */
const MACRO_REFUSAL = 'книга .xlsm содержит макросы — при заполнении они потеряются. '
  + 'Сохраните её как .xlsx (Файл → Сохранить как → Книга Excel) и повторите';

// ═══════════════════════════════════════════════════════════════════════════
// ДАННЫЕ
// ═══════════════════════════════════════════════════════════════════════════

/** Дата → 12.11.2026. Строка ISO тоже приводится: заказчик ждёт dd.mm.yyyy. */
function fmtDate(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const d = String(v.getDate()).padStart(2, '0');
    const m = String(v.getMonth() + 1).padStart(2, '0');
    return d + '.' + m + '.' + v.getFullYear();
  }
  const s = String(v).trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return iso[3] + '.' + iso[2] + '.' + iso[1];
  return s || null;
}

/**
 * Привести профиль компании к одной форме.
 *
 * `settings.company_profile` на проде живёт в двух видах: с вложенным `bank`
 * и с плоскими `bank_bik`/`bank_rs`/`bank_ks`. Обе формы сводим к
 * `company.bank.*`, иначе половина полей банка останется пустой.
 */
function normalizeCompany(raw) {
  const p = (raw && typeof raw === 'object') ? raw : {};
  const bank = (p.bank && typeof p.bank === 'object') ? p.bank : {};
  const pick = (...vals) => {
    for (const v of vals) {
      if (v == null) continue;
      const s = String(v).trim();
      if (s) return s;
    }
    return null;
  };
  return {
    name: pick(p.name, p.short_name, p.full_name),
    full_name: pick(p.full_name, p.name),
    inn: pick(p.inn),
    kpp: pick(p.kpp),
    ogrn: pick(p.ogrn),
    address: pick(p.address, p.legal_address, p.postal_address),
    phone: pick(p.phone, p.telephone),
    email: pick(p.email, p.mail),
    director_name: pick(p.director_name, p.director_full_name, p.director),
    // Без fallback: должность — реквизит документа. Нет в профиле — нет в форме,
    // иначе в доверенность заказчика уедет «Генеральный директор», которого
    // никто не подтверждал (дефект D2 аудита).
    director_title: pick(p.director_title, p.position),
    bank: {
      name: pick(bank.name, p.bank_name),
      bik: pick(bank.bik, p.bank_bik),
      account: pick(bank.account, bank.rs, p.bank_rs, p.bank_account),
      corr_account: pick(bank.corr_account, bank.ks, p.bank_ks, p.bank_corr_account)
    }
  };
}

/** Компания из settings.company_profile. Нет записи — null (не подставляем чужие реквизиты). */
async function loadCompany(db) {
  try {
    const r = await db.query(
      "SELECT value_json FROM settings WHERE key = 'company_profile' LIMIT 1"
    );
    const raw = r.rows[0] && r.rows[0].value_json;
    if (!raw) return null;
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const norm = normalizeCompany(obj);
    // Профиль без ИНН — это не профиль: подставлять пустоту в заявку нельзя.
    return norm.inn ? norm : null;
  } catch (_) {
    return null;
  }
}

/**
 * Данные тендера для подстановки.
 * Колонки читаются по факту схемы: часть контуров не имеет `customer_address`,
 * `tender_number` и т.п., и жёсткий SELECT сорвал бы весь инструмент.
 */
async function loadTenderData(db, tenderId) {
  const cols = (await db.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tenders'`
  )).rows.map((x) => x.column_name);
  const have = new Set(cols);
  if (!have.size) return null;

  // Алиасы обязательны: без них имя колонки результата зависит от того, какая
  // из кандидатов нашлась (`title` против `tender_title`), и чтение `t.title`
  // молча даёт null — так на проде «Предмет» оказался пустым при живом заголовке.
  const pick = (alias, type, ...cands) => {
    const hit = cands.find((c) => have.has(c));
    return (hit ? hit : 'NULL::' + type) + ' AS ' + alias;
  };
  const sel = [
    'id',
    pick('tender_title', 'text', 'tender_title', 'title'),
    pick('customer_name', 'text', 'customer_name'),
    pick('customer_inn', 'text', 'customer_inn'),
    pick('customer_address', 'text', 'customer_address'),
    pick('tender_number', 'text', 'tender_number', 'registry_no'),
    pick('deadline', 'date', 'deadline', 'docs_deadline'),
    pick('contact_person', 'text', 'contact_person', 'tender_contact'),
    pick('contact_phone', 'text', 'contact_phone', 'tender_phone')
  ].join(', ');
  const r = await db.query(`SELECT ${sel} FROM tenders WHERE id = $1 LIMIT 1`, [tenderId]);
  const t = r.rows[0];
  if (!t) return null;
  return {
    id: t.id,
    tender_title: t.tender_title || null,
    customer_name: t.customer_name || null,
    customer_inn: t.customer_inn || null,
    customer_address: t.customer_address || null,
    tender_number: t.tender_number != null ? String(t.tender_number) : null,
    deadline: fmtDate(t.deadline),
    contact_person: t.contact_person || null,
    contact_phone: t.contact_phone || null
  };
}

/**
 * Собрать объект данных для заполнителя.
 *
 * @param {object} db
 * @param {{tenderId?:number, company?:object}} opts
 * @returns {Promise<{ok:boolean, data?:object, error?:string}>}
 */
async function buildData(db, opts) {
  const o = opts || {};
  const tenderId = Number(o.tenderId) || 0;

  // ── Тендер НЕОБЯЗАТЕЛЕН (решение 05.12.2026) ──────────────────────────
  // «В 50% случаев пользователи просят заполнить файлы просто для работы
  // без тендера». Раньше без `tender_id` функция сразу отказывала:
  // «не указан tender_id — данных для формы нет», и сценарий «прислал
  // форму в чат, заполни реквизиты» не работал вовсе.
  //
  // Теперь два режима:
  //   • с тендером   — реквизиты заказчика + позиции (как было);
  //   • без тендера   — реквизиты НАШЕЙ компании и всё, что есть в файле.
  // Заполнять реквизиты исполнителя (наша организация, ИНН, телефон)
  // можно всегда: они лежат в `settings.company_profile` независимо от
  // тендера.
  const tender = tenderId ? await loadTenderData(db, tenderId) : null;
  if (tenderId && !tender) {
    return { ok: false, error: 'тендер #' + tenderId + ' не найден' };
  }

  const company = (o.company && o.company.inn)
    ? normalizeCompany(o.company)
    : await loadCompany(db);
  if (!company) {
    // ── Код отказа: не NO_ARG, а «нет данных» (дефект 05.12.2026) ────────
    // Текст начинался со «нет реквизитов компании», попадал в NO_ARG и
    // давал РП подсказку «это дефект инструмента, сообщи разработчику».
    // На самом деле инструмент исправен: не заполнен профиль компании.
    // Говорим это как проблему данных, а не как поломку.
    // (`fail` здесь недоступен — модуль возвращает объект, код ставится
    // по тексту в `codeByWording`.)
    return {
      ok: false,
      error: 'не заполнен профиль компании: settings.company_profile пуст или без ИНН. '
        + 'Заполните реквизиты в настройках (Настройки → Компания) — тогда форму '
        + 'будет чем заполнять. Либо передайте значения вручную через values'
    };
  }

  // Позиции для циклов `{#items}`: без тендера их нет — это норма, форма
  // табличной части останется пустой, а реквизиты подставятся.
  const items = tenderId ? await loadTenderPositions(db, tenderId) : [];

  // ── Кто работает с Мимиром → контактное лицо в форме (06.12.2026) ─────
  // `actor` — сотрудник, от имени которого идёт разговор (РП, тендерный
  // специалист). Именно его имя, телефон и почта должны стоять в строке
  // «Контактное лицо» формы КП: с заказчиком общается он, а не директор.
  //
  // Данные берём из `users` — там у каждого РП заполнены name, phone, email.
  // Если пользователь не определён (вызов из фона), `actor` пуст, и
  // подстановка честно уходит на реквизиты компании.
  const actor = await loadActorContact(db, Number(o.actorId) || 0);

  return {
    ok: true,
    data: { tender: tender || {}, company, items, actor },
    standalone: !tenderId
  };
}

/**
 * Контактные данные сотрудника, который работает с Мимиром.
 *
 * @param {object} db
 * @param {number} actorId — id пользователя (`__userId` из executeTool)
 * @returns {Promise<{contact_person:string|null, contact_phone:string|null,
 *                    contact_email:string|null, role:string|null}>}
 */
async function loadActorContact(db, actorId) {
  const empty = { contact_person: null, contact_phone: null, contact_email: null, role: null };
  if (!db || !(actorId > 0)) return empty;

  // Колонки читаем по факту схемы: в разных контурах набор различается, и
  // жёсткая ссылка на отсутствующую колонку уронила бы всё заполнение.
  let have = new Set();
  try {
    const r = await db.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'users'`);
    have = new Set(r.rows.map((x) => x.column_name));
  } catch (_) { return empty; }
  if (!have.size) return empty;

  const pick = (names) => {
    const hit = names.find((n) => have.has(n));
    return hit ? hit : null;
  };
  const nameCol = pick(['name', 'full_name', 'display_name']);
  const phoneCol = pick(['phone', 'phone_number', 'mobile']);
  const emailCol = pick(['email', 'email_work']);
  if (!nameCol && !phoneCol && !emailCol) return empty;

  const sel = [
    'id',
    'role',
    nameCol ? nameCol : 'NULL::text AS name_dummy',
    phoneCol ? phoneCol : 'NULL::text AS phone_dummy',
    emailCol ? emailCol : 'NULL::text AS email_dummy'
  ].join(', ');

  try {
    const r = await db.query(`SELECT ${sel} FROM users WHERE id = $1 LIMIT 1`, [actorId]);
    const u = r.rows[0];
    if (!u) return empty;
    const val = (col, dummy) => (col ? String(u[col] == null ? '' : u[col]).trim() || null : null);
    return {
      contact_person: val(nameCol, 'name_dummy'),
      contact_phone: val(phoneCol, 'phone_dummy'),
      contact_email: val(emailCol, 'email_dummy'),
      role: u.role ? String(u.role) : null
    };
  } catch (_) { return empty; }
}

/**
 * JSON из jsonb-колонки: `pg` отдаёт объект, но после ручных правок и старых
 * записей встречается строка. Ошибка разбора — не повод падать: позиций
 * просто не будет, реквизиты всё равно подставятся.
 */
function safeJson(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(String(v)); } catch (_) { return null; }
}

/**
 * Позиции ведомости объёмов для циклов `{#items}`/`{#positions}` в формах.
 *
 * Где лежат: `tkp_quick_sessions.stage_state.positions` (то же место, что
 * читают `get_analysis` и `patch_position`). В `estimate_draft` позиций часто
 * нет — там смета, и она бывает пустой. Нет сессии — возвращаем пустой массив,
 * а не ошибку: реквизиты заказчика и компании в форму подставляются всё равно.
 *
 * Поля каждого элемента повторяют имена ДВ (name/unit/qty/mh), чтобы в шаблоне
 * работали оба вида: `{#items}{name}{/items}`.
 */
async function loadTenderPositions(db, tenderId) {
  if (!db || !tenderId) return [];
  let row = null;
  try {
    // Сессий у тендера бывает несколько: последняя по id часто пустая
    // (только что создали, анализ не прошёл). Берём ту, где позиций больше —
    // иначе форма уходила с пустой табличной частью при живой ведомости.
    row = (await db.query(
      "SELECT stage_state, estimate_draft FROM tkp_quick_sessions "
      + 'WHERE tender_id = $1 '
      + "ORDER BY COALESCE(jsonb_array_length(stage_state->'positions'), 0) DESC, id DESC LIMIT 1",
      [tenderId]
    )).rows[0];
  } catch (_) {
    // Старая схема без stage_state или невалидный jsonb — пробуем без сортировки.
    try {
      row = (await db.query(
        'SELECT stage_state, estimate_draft FROM tkp_quick_sessions '
        + 'WHERE tender_id = $1 ORDER BY id DESC LIMIT 1', [tenderId]
      )).rows[0];
    } catch (_e) {
      return [];
    }
  }
  if (!row) return [];

  const st = (row.stage_state && typeof row.stage_state === 'object')
    ? row.stage_state
    : (typeof row.stage_state === 'string' ? safeJson(row.stage_state) : null);
  let list = (st && Array.isArray(st.positions)) ? st.positions : [];

  if (!list.length) {
    const ed = (row.estimate_draft && typeof row.estimate_draft === 'object')
      ? row.estimate_draft
      : (typeof row.estimate_draft === 'string' ? safeJson(row.estimate_draft) : null);
    if (ed && Array.isArray(ed.items)) list = ed.items;
  }

  return list.map((p, i) => {
    const rawQty = p && (p.qty != null ? p.qty : p.volume);
    const rawPrice = p && (p.price != null ? p.price : p.cost);
    // Нет значения — ПУСТАЯ строка, а не 0: docxtemplater поставит прочерк, и
    // РП увидит «объём не указан», а не «ноль кубов». Ноль — это утверждение
    // о количестве, которого в ведомости нет.
    const qty = rawQty == null || String(rawQty).trim() === '' ? null : Number(rawQty);
    const price = rawPrice == null || String(rawPrice).trim() === '' ? null : Number(rawPrice);
    const total = (p && p.total != null) ? Number(p.total)
      : (qty != null && price != null ? qty * price : null);
    const norm = (x) => (x == null ? '' : x);
    const money = (x) => (x == null ? '' : Number(x).toLocaleString('ru-RU',
      { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    // Теги оборудования (`{tag}`/`{size}`/`{qty}` объектов) сворачиваем в
    // строку: в форме заявки нужен перечень «Р-301С, DN 100», а не массив.
    const objs = Array.isArray(p && p.objects) ? p.objects : [];
    const tags = objs.map((o) => [o.tag, o.size].filter(Boolean).join(' ')).filter(Boolean).join(', ');
    const objQty = objs.reduce((s, o) => s + (Number(o.qty) || 0), 0);
    return {
      n: i + 1,
      id: (p && (p.id || p.pid)) || ('p' + (i + 1)),
      name: String((p && (p.name || p.title)) || ''),
      unit: String((p && (p.unit || p.ed)) || ''),
      qty: norm(qty),
      volume: norm(qty),
      mh: norm(p && p.mh != null ? Number(p.mh) : null),
      price: norm(price),
      total: norm(total),
      total_str: money(total),
      price_str: money(price),
      // Период и категория — то, что РП вписывает в график и в форму заявки.
      period: String((p && p.period) || ''),
      period_start: String((p && p.period_start) || ''),
      period_end: String((p && p.period_end) || ''),
      category: String((p && (p.category_name || p.category_code)) || ''),
      method: String((p && (p.method_name || p.method_code)) || ''),
      objects: tags,
      objects_qty: objQty || '',
      // Что не хватает по позиции — прямо в форму, если шаблон это просит.
      problems: Array.isArray(p && p.problems) ? p.problems.join('; ') : ''
    };
  });
}

/**
 * Прочитать позиции ведомости объёмов для циклов `{#items}` / `{#positions}`
 * в формах (этап 0ц, 23.11.2026).
 *
 * Зачем: `flatAliases` собирал только скалярные псевдонимы, массивов в
 * payload не попадало вовсе. Настоящая форма заявки почти всегда содержит
 * табличную часть (`{#items}{name}{/items}`), и она заполнялась прочерками —
 * РП получал «пустую» анкету с целыми реквизитами. Циклы обязаны получать
 * данные, иначе инструмент бесполезен для главного сценария.
 */
function arrayAliases(data) {
  const d = data || {};
  const out = {};
  const t = d.tender || {};
  // Любой массив из данных доезжает до docxtemplater. Раньше список был
  // захардкожен (`items`/`positions`) и `{#lots}{name}{/lots}` с живым
  // массивом `lots` давал прочерк, хотя разбор обещал заполнение
  // (дефект F-2 десятого аудита).
  const add = (key, arr) => {
    if (!Array.isArray(arr)) return;
    // docxtemplater ищет ключ цикла ЛИТЕРАЛЬНО, как и точечные псевдонимы.
    out[key] = arr;
    const short = key.split('.').pop();
    if (short !== key && out[short] === undefined) out[short] = arr;
  };
  for (const [k, v] of Object.entries(d)) {
    if (k === 'tender' || k === 'company') continue;
    add(k, v);
  }
  for (const [k, v] of Object.entries(t)) {
    if (!Array.isArray(v)) continue;
    add('tender.' + k, v);
  }
  return out;
}

/**
 * Привести вложенные пути внутри циклов к синтаксису docxtemplater.
 *
 * `{#items}{items.name}{/items}` — типичная запись в формах, но внутри цикла
 * движок ищет поле в ЭЛЕМЕНТЕ и берёт короткое имя; `items.name` там находит
 * массив и подставляет прочерк. Форма при этом «заполняется» — с пустой
 * табличной частью, что хуже явной ошибки. Переписываем `{items.name}` →
 * `{name}` ТОЛЬКО внутри соответствующего блока, чтобы не задеть поля вне
 * цикла и не создать ложных подстановок.
 *
 * Вложенные циклы обрабатываются изнутри наружу: замена внутри уже
 * укороченного блока безопасна, потому что префикс у каждого свой.
 *
 * @param {string} xml
 * @returns {{xml:string, fixed:number}}
 */
function normalizeLoopPaths(xml) {
  let fixed = 0;

  /**
   * Рекурсивный проход: находим `{#tag}`, ищем парный `{/tag}`, нормализуем
   * тело (там могут быть вложенные циклы) и идём дальше за закрывающий маркер.
   *
   * Именно рекурсия, а не `while` с заменой по regex: цикл по regex на
   * неизменяемом блоке крутился вечно либо требовал маркеров-заглушек,
   * которые в прошлой версии вместе с `{#tag}` вырезались из документа.
   */
  function walk(text) {
    let out = '';
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf('{#', i);
      if (open < 0) { out += text.slice(i); break; }
      out += text.slice(i, open);

      const mOpen = /^\{#\s*([A-Za-z0-9_.А-Яа-я-]+)\s*\}/.exec(text.slice(open));
      if (!mOpen) { out += text[open]; i = open + 1; continue; }
      const tag = mOpen[1];
      const bodyStart = open + mOpen[0].length;
      const closeRe = new RegExp('\\{\\/\\s*' + tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\}');
      const mClose = closeRe.exec(text.slice(bodyStart));
      if (!mClose) { out += text.slice(open, bodyStart); i = bodyStart; continue; }

      const bodyEnd = bodyStart + mClose.index;
      let inner = walk(text.slice(bodyStart, bodyEnd));

      // Вложенные циклы тоже обязаны быть короткими: `{#items.sub}` движок
      // не находит (ищет поле `items.sub` в элементе), а `{#sub}` — находит.
      // Укорачиваем маркеры и ссылки на них внутри этого блока.
      const tagEsc = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const reNestedOpen = new RegExp('\\{#\\s*' + tagEsc + '\\.([A-Za-z0-9_.А-Яа-я-]+)\\s*\\}', 'g');
      const reNestedClose = new RegExp('\\{\\/\\s*' + tagEsc + '\\.([A-Za-z0-9_.А-Яа-я-]+)\\s*\\}', 'g');
      const nestedTags = [];
      inner = inner.replace(reNestedOpen, (_all, sub) => {
        nestedTags.push(sub);
        fixed += 1;
        return '{#' + sub + '}';
      });
      inner = inner.replace(reNestedClose, (_all, sub) => {
        fixed += 1;
        return '{/' + sub + '}';
      });
      // `{items.sub.v}` → `{v}`, но только для ВНУТРЕННЕГО элемента: внешний
      // `{items.name}` уже укорочен ниже отдельным правилом.
      const reTag = new RegExp('\\{\\s*' + tagEsc + '\\.([A-Za-z0-9_.А-Яа-я-]+)\\s*\\}', 'g');
      const body = inner.replace(reTag, (_all, field) => {
        // Если поле относится к вложенному циклу (`sub.v`), его префикс уже
        // укорочен правилом выше — здесь остаются только прямые поля элемента.
        const head = field.split('.')[0];
        if (nestedTags.indexOf(head) >= 0) return '{' + field.slice(head.length + 1) + '}';
        fixed += 1;
        return '{' + field + '}';
      });

      out += '{#' + tag + '}' + body + '{/' + tag + '}';
      i = bodyEnd + mClose[0].length;
    }
    return out;
  }

  return { xml: walk(String(xml || '')), fixed };
}

/**
 * Плоские псевдонимы для docx-плейсхолдеров.
 *
 * `{{customer_name}}` и `{company.inn}` — оба вида встречаются в формах.
 * docxtemplater НЕ раскрывает точечные пути как вложенные объекты: `{company.inn}`
 * ищется как ЛИТЕРАЛЬНЫЙ ключ `'company.inn'` (проверено на 3.50 — вложенный
 * объект даёт прочерк). Поэтому точечные пути кладём отдельными ключами,
 * а не только вложенными объектами.
 *
 * Голый `{inn}` намеренно НЕ задаём: в договоре это ИНН заказчика, и
 * подстановка нашего ИНН заказчику — дефект документа, а не удобство.
 */
function flatAliases(data) {
  const d = data || {};
  const t = d.tender || {};
  const c = d.company || {};
  const b = c.bank || {};
  return {
    customer_name: t.customer_name || '',
    customer_inn: t.customer_inn || '',
    customer_address: t.customer_address || '',
    tender_title: t.tender_title || '',
    tender_number: t.tender_number || '',
    deadline: t.deadline || '',
    contact_person: t.contact_person || '',
    contact_phone: t.contact_phone || '',
    company_name: c.name || '',
    company_full_name: c.full_name || '',
    company_inn: c.inn || '',
    company_kpp: c.kpp || '',
    company_ogrn: c.ogrn || '',
    company_address: c.address || '',
    company_phone: c.phone || '',
    company_email: c.email || '',
    director_name: c.director_name || '',
    director_title: c.director_title || '',
    bank_name: b.name || '',
    bank_bik: b.bik || '',
    bank_account: b.account || '',
    bank_corr_account: b.corr_account || '',
    // Синонимичные английские токены, которые встречаются в шаблонах.
    customer: t.customer_name || '',
    supplier: c.name || '',
    executor: c.name || '',
    inn_company: c.inn || '',
    kpp: c.kpp || '',
    ogrn: c.ogrn || '',
    bik: b.bik || '',
    bank: b.name || '',
    account: b.account || '',
    corr_account: b.corr_account || '',
    phone: c.phone || '',
    email: c.email || '',

    // Точечные пути — литеральными ключами (см. шапку функции).
    'tender.customer_name': t.customer_name || '',
    'tender.customer_inn': t.customer_inn || '',
    'tender.customer_address': t.customer_address || '',
    'tender.tender_title': t.tender_title || '',
    'tender.tender_number': t.tender_number || '',
    'tender.deadline': t.deadline || '',
    'tender.contact_person': t.contact_person || '',
    'tender.contact_phone': t.contact_phone || '',
    'company.name': c.name || '',
    'company.full_name': c.full_name || '',
    'company.inn': c.inn || '',
    'company.kpp': c.kpp || '',
    'company.ogrn': c.ogrn || '',
    'company.address': c.address || '',
    'company.phone': c.phone || '',
    'company.email': c.email || '',
    'company.director_name': c.director_name || '',
    'company.director_title': c.director_title || '',
    'company.bank.name': b.name || '',
    'company.bank.bik': b.bik || '',
    'company.bank.account': b.account || '',
    'company.bank.corr_account': b.corr_account || '',

    // ── Псевдонимы шаблонов писем и отчётов (этап 0р, 23.11.2026) ─────────
    // Шаблоны `obs-letter-tpl` / `customer-letter-tpl` написаны не теми
    // именами, что `company_*`: 14 из 17 тегов не находились, письмо уходило
    // с прочерками в реквизитах и подписи. Набор взят из живых шаблонов,
    // а не выдуман: проверено разбором templates/*.docx.
    company_org_short: c.short_name || c.name || '',
    company_inn_kpp: [c.inn, c.kpp].filter(Boolean).join(' / '),
    company_bank_name: b.name || '',
    company_bank_account: b.account || '',
    company_bank_corr_account: b.corr_account || '',
    company_bank_bic: b.bik || '',
    gendir_position: c.director_title || 'Генеральный директор',
    gendir_name: c.director_name || '',
    // Подпись и расшифровка — тот же человек, что директор. Отдельные ключи,
    // потому что шаблоны просят их раздельно (`{подпись}`/`{расшифровка подписи}`
    // и `{gendir_name}` в разных местах).
    'подпись': c.director_name || '',
    'расшифровка подписи': c.director_name || '',
    executor_name: c.executor_name || c.director_name || '',
    executor_phone_email: [c.phone, c.email].filter(Boolean).join(', ')
  };
}

/**
 * Имена тегов, которые docxtemplater берёт из ЭЛЕМЕНТА цикла, а не из корня.
 *
 * ОДНА функция на разбор и заполнение: раньше `missing` в заполнителе их
 * исключала, а `analyzeDocx` — нет, и разбор обещал 0 заполнимых полей при
 * заполнителе, делающем 2 (дефект FAIL-1 восьмого аудита).
 *
 * ВАЖНО: исключаем только теги, которые встречаются ВНУТРИ блока цикла и
 * НЕ встречаются вне его. Одноимённый `{qty}` после `{/items}` — обычное поле,
 * и его пропуск давал «тихий прочерк» (дефект FAIL-5).
 *
 * И главное: тег исключается ТОЛЬКО если массив СВОЕГО цикла реально пришёл
 * и непуст. Раньше проверка была «есть ли хоть один живой массив в документе»,
 * и при двух циклах (один пуст, другой с данными) пустой давал прочерк без
 * предупреждения и завышенный `filled` (дефекты F-1/F-2 десятого аудита).
 *
 * @param {string} xml
 * @param {object} [payload] — данные подстановки
 * @returns {Set<string>}
 */
function loopTagNames(xml, payload) {
  const inLoop = new Set();
  const outside = new Set();
  const src = String(xml || '');

  // 1. Блоки циклов: имя массива → теги внутри ЭТОГО блока.
  const loopRe = /\{#\s*([A-Za-z0-9_.А-Яа-я-]+)\s*\}([\s\S]*?)\{\/\s*\1\s*\}/g;
  let lm;
  /** имя массива → Set имён тегов внутри его блока */
  const byArray = new Map();
  while ((lm = loopRe.exec(src)) !== null) {
    const arrName = lm[1].split('.').pop();
    const body = lm[2];
    const names = byArray.get(arrName) || new Set();
    names.add(arrName);
    const innerRe = /\{\s*([A-Za-z0-9_][\w.А-Яа-я-]*)\s*\}/g;
    let im;
    while ((im = innerRe.exec(body)) !== null) names.add(im[1].split('.').pop());
    byArray.set(arrName, names);
    for (const n of names) inLoop.add(n);
  }

  // 2. Тот же текст БЕЗ блоков циклов: теги здесь — обычные поля.
  const stripped = src.replace(loopRe, ' ');
  const outRe = /\{\s*([A-Za-z0-9_][\w.А-Яа-я-]*)\s*\}/g;
  let om;
  while ((om = outRe.exec(stripped)) !== null) outside.add(om[1].split('.').pop());

  // 3. Жив ли массив ИМЕННО ЭТОГО цикла.
  const alive = (arrName) => {
    if (!payload) return false;
    const v = payload[arrName];
    return Array.isArray(v) && v.length > 0;
  };

  // 4. Тег — «чисто цикловый», только если его массив жив и непуст.
  const result = new Set();
  for (const [arrName, names] of byArray.entries()) {
    if (!alive(arrName)) continue;
    for (const t of names) {
      if (!outside.has(t)) result.add(t);
    }
  }
  return result;
}

/**
 * Раздел для каждого абзаца docx.
 *
 * ОТКЛЮЧЕНО ОСОЗНАННО (10-й аудит). Эвристика «заголовок раздела» ловила
 * прозу («Сведения о заказчике приведены в приложении 1»), не узнавала
 * легитимные формы («Сведения о заказчике блока 1», «Реквизиты заказчика»)
 * и глушила целые блоки анкет, а в обратную сторону пускала наши реквизиты
 * в графу заказчика. Каждая правка порождала новый регресс.
 *
 * Принадлежность поля заказчику решается ПО ПОДПИСИ: `guardCustomerMismatch`
 * в form-field-map (`КПП заказчика` → не наше, `ИНН заказчика` → реквизит
 * заказчика). Это проверяемо и не зависит от вёрстки блока.
 *
 * Функция оставлена как точка расширения и возвращает '' — «разделов нет».
 *
 * @returns {string[]} пустые разделы
 */
function docxSections(paras) {
  return new Array((paras || []).length).fill('');
}

/** Есть ли значение (null и пустая строка — нет). */
function hasValue(v) {
  if (v == null) return false;
  const s = String(v).trim();
  return !!s && s !== '—';
}

// ═══════════════════════════════════════════════════════════════════════════
// DOCX
// ═══════════════════════════════════════════════════════════════════════════

function loadDocxLibs() {
  // Lazy-require: тесты без установленных пакетов не должны падать на импорте.
  const Docxtemplater = require('docxtemplater');
  const PizZip = require('pizzip');
  return { Docxtemplater, PizZip };
}

/**
 * Причина отказа docxtemplater человеческим текстом.
 *
 * `e.message` у него — «Multi error», за которым лежит список с полями
 * (xtag, explanation, file). Без разбора РП видит бесполезное «Multi error»
 * и не знает, какой тег править.
 */
function describeDocxError(e) {
  const parts = [];
  const props = (e && e.properties) || {};
  if (props.xtag || props.explanation) {
    parts.push('тег «' + String(props.xtag || '').slice(0, 60) + '»: '
      + String(props.explanation || '').slice(0, 160));
  }
  const errs = (e && e.properties && Array.isArray(e.properties.errors)) ? e.properties.errors : [];
  for (const one of errs.slice(0, 3)) {
    const p = (one && one.properties) || {};
    parts.push('«' + String(p.xtag || '').slice(0, 40) + '» — '
      + String(p.explanation || one.message || '').slice(0, 140));
  }
  if (!parts.length) {
    const msg = (e && e.message) ? String(e.message) : 'ошибка шаблона';
    return msg.slice(0, 300) + '. Проверьте теги: в документе должны быть парные {…} без пробелов внутри';
  }
  return parts.join('; ') + '. Тег с пробелом внутри ({customer name}) или смешанные {{…}} / {…} не поддерживаются';
}

/** Части docx, где встречаются теги и подписи. */
const DOCX_TEXT_PARTS = /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/;

function xmlDecode(s) {
  return String(s == null ? '' : s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, '&');
}

function xmlEncode(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Текст документа: все `<w:t>` из перечисленных частей, склеенные. */
function docxPartsXml(zip) {
  const out = [];
  for (const name of Object.keys(zip.files || {})) {
    if (!DOCX_TEXT_PARTS.test(name)) continue;
    const f = zip.files[name];
    if (!f || f.dir) continue;
    try {
      out.push({ name, xml: f.asText() });
    } catch (_) { /* часть нечитаема — пропускаем */ }
  }
  return out;
}

/** Собрать абзацы с текстом и позициями t-узлов — для разбора «подпись: ___». */
function paragraphsOf(xml) {
  const paras = [];
  const pRe = /<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
  let m;
  while ((m = pRe.exec(xml)) !== null) {
    const pXml = m[0];
    const tRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
    let tm;
    const texts = [];
    while ((tm = tRe.exec(pXml)) !== null) texts.push(xmlDecode(tm[1]));
    const text = texts.join('');
    if (text.trim()) paras.push({ index: m.index, xml: pXml, text });
  }
  return paras;
}

/** Есть ли в xml полноценные плейсхолдеры `{...}` (в т.ч. `{{...}}`). */
function hasDocxPlaceholders(xml) {
  // Одиночные фигурные скобки в тексте формы тоже бывают («{ }»), поэтому
  // требуем внутри осмысленный токен без пробелов.
  return /\{\{?\s*[A-Za-zА-Яа-я_][\w.А-Яа-я-]*\s*\}?\}/.test(xml);
}

/**
 * Подсказка формы: абзац ЦЕЛИКОМ состоит из фразы в скобках —
 * `(должность полностью)`, `(название города)`. Так устроены формы ЮНИПРО и
 * Хартии: значение пишется ВМЕСТО подсказки.
 *
 * Берём ТОЛЬКО однозначные случаи:
 *   • точное совпадение с синонимом (confidence === 'high');
 *   • в подсказке нет запятой и «и» — иначе форма просит НЕСКОЛЬКО значений
 *     («сокращенное наименование Участника, ИНН»), и подстановка одного из них
 *     молча потеряет второе. Такие поля уходят в «заполнить вручную».
 */
function parseHint(text) {
  const t = String(text || '').trim();
  const m = t.match(/^\(([^()]{2,140})\)$/);
  if (!m) return null;
  const inner = m[1].trim();
  if (!inner) return null;
  if (/[,;]|\sи\s/i.test(inner)) return { inner, ambiguous: true };
  return { inner, ambiguous: false };
}

/**
 * Заменить текст абзаца на значение: первый `<w:t>` получает значение,
 * остальные очищаются. Вёрстка (rPr, выравнивание, рамки) остаётся прежней —
 * она живёт в свойствах, а не в тексте.
 */
function replaceParagraphText(paragraphXml, value) {
  const tRe = /(<w:t(?:\s[^>]*)?>)([\s\S]*?)(<\/w:t>)/g;
  let m;
  let first = true;
  let out = '';
  let last = 0;
  while ((m = tRe.exec(paragraphXml)) !== null) {
    out += paragraphXml.slice(last, m.index);
    last = m.index + m[0].length;
    if (first) {
      out += m[1] + xmlEncode(value) + m[3];
      first = false;
    } else {
      // Остальные текстовые куски абзаца чистим: подсказка не должна
      // остаться рядом со значением («ООО Асгард (наименование)»).
      out += m[1] + m[3];
    }
  }
  out += paragraphXml.slice(last);
  return first ? { ok: false, xml: paragraphXml } : { ok: true, xml: out };
}

/**
 * Остаток текста метки после вычитания ВСЕХ найденных синонимов.
 * Пустой остаток → сегмент состоит только из подписи поля (это перечисление
 * полей, а не слипшаяся метка с подставленным значением).
 *
 * @param {string} text
 * @returns {string}
 */
function labelRemainder(text) {
  const n = fieldMap.normLabel(text);
  if (!n) return '';
  const consumed = new Array(n.length).fill(false);
  const list = Object.entries(fieldMap.FIELD_SYNONYMS || {})
    .map(([label, key]) => [fieldMap.normLabel(label), key])
    .sort((a, b) => b[0].length - a[0].length);
  for (const [syn] of list) {
    if (!syn) continue;
    let from = 0;
    for (;;) {
      const at = n.indexOf(syn, from);
      if (at < 0) break;
      const to = at + syn.length;
      let free = true;
      for (let i = at; i < to; i += 1) if (consumed[i]) { free = false; break; }
      if (free) for (let i = at; i < to; i += 1) consumed[i] = true;
      from = at + syn.length;
    }
  }
  let rest = '';
  for (let i = 0; i < n.length; i += 1) if (!consumed[i]) rest += n[i];
  return rest.replace(/[\s:,.«»"'()№\-–—]/g, '');
}

/**
 * Сколько РАЗНЫХ полей находится в тексте метки. Один — подпись, два и больше —
 * уже слипшаяся фраза («Предмет: Уборка Срок»), где подставлять опасно.
 *
 * Считаем ЖАДНО по длине синонима: длинное вхождение «поглощает» свою область,
 * поэтому «ИНН заказчика» = ОДНО поле (синоним «инн заказчика» перекрывает и
 * «инн», и «заказчик»), а «Предмет: Уборка Срок» = ДВА (разные области,
 * разные ключи). Так признак «метка слиплась» не зависит от того, есть ли в
 * документе теги — именно это расхождение было в дефектах FAIL-1 и T13.
 *
 * @param {string} text
 * @returns {string[]} ключи найденных полей
 */
function fieldsInLabel(text) {
  const raw = String(text || '');
  const n = fieldMap.normLabel(raw);
  if (!n) return [];
  const consumed = new Array(n.length).fill(false);
  const keys = new Set();
  // Длинные синонимы первыми: они точнее и перекрывают короткие.
  const list = fieldMap.FIELD_SYNONYMS
    ? Object.entries(fieldMap.FIELD_SYNONYMS)
      .map(([label, key]) => [fieldMap.normLabel(label), key])
      .sort((a, b) => b[0].length - a[0].length)
    : [];
    for (const [syn, key] of list) {
    if (!syn) continue;
    let from = 0;
    for (;;) {
      const at = n.indexOf(syn, from);
      if (at < 0) break;
      const to = at + syn.length;
      let free = true;
      for (let i = at; i < to; i += 1) if (consumed[i]) { free = false; break; }
      if (free) {
        for (let i = at; i < to; i += 1) consumed[i] = true;
        // Приводим к ИТОГОВОМУ полю: «заказчик» + «наименование организации»
        // дают company.name и company.name → это ОДНО поле «заказчик», а не
        // два. Без приведения «Заказчик (наименование организации)» считался
        // слипшейся меткой и блокировался (дефект FAIL-1 седьмого аудита).
        //
        // Guard вернул null — парного поля у заказчика нет («КПП заказчика»).
        // Это НЕ «поля нет»: подпись найдена, просто подставлять нечего.
        // Помечаем отдельным префиксом `!`, чтобы признак «два поля» не
        // терялся при перечислении («КПП заказчика, ИНН заказчика» — два
        // поля, одно место — подставлять нельзя). Маска `~` осталась для
        // обратной совместимости и обрабатывается так же.
        const guarded = fieldMap.guardCustomerMismatch(key, n);
        keys.add(guarded || ('!' + key));
      }
      from = at + syn.length;
    }
  }
  // Маски `!key` / `~key` — подпись есть, парного поля нет. Возвращаем как
  // псевдоключ: для признака «сколько полей» он считается, для подстановки —
  // нет (resolveLabelField такие ключи не выбирает).
  return Array.from(keys).map((k) => (k.charAt(0) === '~' ? '!' + k.slice(1) : k));
}

/**
 * Найти поле для метки с учётом «загрязнения» — текста, который в метку не
 * входит (подставленное значение или тег).
 *
 * ОДНА функция на разбор и заполнение — это и есть инвариант «разбор обещает
 * ровно то, что сделает заполнитель». Раньше решения принимались в двух
 * местах и расходились (дефекты FAIL-1 и T13 аудита).
 *
 * Правило блокировки — не «есть ли тег», а «сколько полей в метке»:
 *   • одно поле → подпись цела, подставляем («ПАО «Т Плюс» ИНН» → ИНН);
 *   • два и больше → метка слиплась после подстановки («Предмет: Уборка
 *     Срок» содержит и «предмет», и «срок») — только вручную.
 * Признак не зависит от того, есть ли в документе теги: поэтому разбор и
 * заполнение принимают одинаковое решение и на смешанных формах.
 *
 * @param {string} label
 * @param {string} context — текст абзаца (для разбора «ИНН» по контексту)
 * @returns {{found:object|null, matchLabel:string, blocked:boolean}}
 */
function resolveLabelField(label, context) {
  const keys = fieldsInLabel(label);
  if (keys.length <= 1) {
    return { found: fieldMap.findField(label, context), matchLabel: label, blocked: false };
  }
  // Несколько полей в метке. Различаем ДВА случая, и это важно:
  //   • перечисление «ИНН, КПП» — каждый сегмент состоит ТОЛЬКО из подписи
  //     поля (лишнего текста нет). Место под значение одно, подстановка
  //     одного из них молча потеряет второе (FAIL-2) → блокируем.
  //   • слипшаяся метка «Предмет: Уборка Срок» — в одном сегменте есть
  //     текст, которого нет ни в одном синониме (подставленное значение).
  //     Чистый сегмент справа («Срок») — настоящее поле → разрешаем.
  // Признак — «остаток» текста после вычитания всех синонимов.
  const segments = String(label).split(/[,;]/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  // Сегмент с тегом {…} — это НЕ «чистая подпись перечисления»: имя тега
  // (`customer_name`) само может совпасть с синонимом, и признак «весь текст
  // объясняется словарём» даст ложное «перечисление полей».
  const hasTag = (seg) => /\{[^{}]*\}/.test(seg);
  // Перечисление = в КАЖДОМ сегменте есть поле И нет лишнего текста.
  // «ИНН, КПП» и «БИК, расчетный счет» — перечисление (блокируем).
  // «Заказчик: ПАО X, ИНН заказчика» — нет: в первом сегменте значение.
  const everySegmentPure = segments.length > 1
    && segments.every((seg) => {
      if (hasTag(seg)) return false;
      const keys = fieldsInLabel(seg);
      if (!keys.length) return false;
      // Сегмент без найденного поля — не подпись, а значение.
      //
      // Второй признак — есть ли в сегменте текст, который не объясняется ни
      // синонимом, ни служебными словами («заказчика», «участника», «банка»).
      // «КПП заказчика» — чистое перечисление; «Заказчик: ПАО «Т Плюс»» —
      // подпись со ЗНАЧЕНИЕМ (там остаётся «пао т плюс»), и такие сегменты
      // перечислением не считаются (11.6). Раньше требовался полностью
      // пустой остаток, и «КПП заказчика» блокировался ложно (FAIL-6).
      // «заказчика» / «участника» — падежные формы, которых нет в словаре.
      // Убираем их ДО общей чистки: иначе «заказчик» съедает основу и в
      // остатке повисает хвост «а», из-за чего чистое перечисление считалось
      // «подпись со значением» (дефект FAIL-6).
      return labelRemainder(seg)
        .replace(/заказчика|участника|поставщика|исполнителя|банка/g, '')
        .replace(/заказчик|участник|поставщик|исполнитель|банк|организации/g, '')
        .replace(/^а$/, '')
        .length === 0;
    });
  if (everySegmentPure) {
    return { found: null, matchLabel: label, blocked: true };
  }
  let best = null;
  for (const seg of segments) {
    const segKeys = fieldsInLabel(seg);
    // `!key` — подпись есть, но парного поля у заказчика нет: подставлять
    // нечего, сегмент не даёт значения (FAIL-6 восьмого аудита).
    if (segKeys.length !== 1 || segKeys[0].charAt(0) === '!') continue;
    const f = fieldMap.findField(seg, context);
    if (f && f.confidence === 'high' && (!best || seg.length > best.label.length)) {
      best = { found: f, label: seg };
    }
  }
  return {
    found: best ? best.found : null,
    matchLabel: best ? best.label : label,
    blocked: !best
  };
}

/**
 * Разобрать «абзацы с местом под значение»: подчёркивания и подсказки.
 * Возвращает список { label, where, found, hint }.
 *
 * @param {string} xml — XML одной части docx
 * @param {object} data
 * @param {string} [partName] — имя части (`word/document.xml`, `word/header1.xml`):
 *   попадает в `where`, иначе РП ищет подпись не в том месте документа (F-6).
 */
function labeledAnchors(xml, data, partName) {
  const anchors = [];
  const part = String(partName || 'word/document.xml');
  const paras = paragraphsOf(xml);
  // Разделы ОТКЛЮЧЕНЫ (10-й аудит) — см. `docxSections`.
  const sections = docxSections(paras);
  for (let idx = 0; idx < paras.length; idx += 1) {
    const p = paras[idx];
    const section = sections[idx] || '';
    // 1. «Заказчик: ______» — место под значение.
    const blank = p.text.match(/_{2,}/);
    if (blank) {
      const label = p.text.slice(0, blank.index).replace(/[\s:.\-–—]+$/, '').trim();
      if (label && label.length <= 120) {
        // Абзац с тегом И линией: после рендера тег станет значением, и часть
        // метки «загрязнится». Резолвим ТОЙ ЖЕ функцией, что заполнитель:
        // если чистый сегмент находится — поле заполнится, если нет — уйдёт
        // в «вручную». Так разбор и заполнение не расходятся (FAIL-1).
        const tags = (p.text.match(/\{\{?\s*([A-Za-zА-Яа-я_][\w.А-Яа-я-]*)\s*\}?\}/g) || [])
          .map((t) => t.replace(/[{}]/g, '').trim());
        // Та же функция, что заполнитель: метка с двумя полями блокируется,
        // с одним — заполняется. Признак не зависит от наличия тегов, поэтому
        // разбор и заполнение не расходятся (FAIL-1, T13, F6).
        const resolved = resolveLabelField(label, p.text);
        // Раздел «о заказчике» + наше поле — заполнитель откажет, разбор
        // обязан показать «вручную», а не обещать подстановку (FAIL-8).
        const sectionBlocks = section === 'customer'
          && resolved.found && String(resolved.found.key).startsWith('company.');
        anchors.push({
          label,
          where: 'абзац ' + part,
          found: resolved.found,
          hint: true,
          skipReason: sectionBlocks
            ? 'раздел «о заказчике», а поле наше'
            : (resolved.found
              ? blankSlotReason(p.text.replace(/\{[^{}]*\}/g, ' '))
              : (tags.length ? 'в абзаце тег {…}, и метка после подстановки не распознаётся стабильно'
                : 'метка содержит несколько полей — заполните вручную'))
        });
      }
      continue;
    }
    // 2. Абзац-подсказка целиком: «(должность полностью)».
    const hint = parseHint(p.text);
    if (hint) {
      if (hint.ambiguous) {
        anchors.push({ label: '(' + hint.inner + ')', where: 'подсказка', found: null, hint: false });
        continue;
      }
      anchors.push({
        label: hint.inner,
        where: 'подсказка',
        found: fieldMap.findField(hint.inner, p.text),
        hint: true,
        skipReason: null
      });
    }
  }
  return anchors;
}

/**
 * Разбор docx-формы: какие поля есть и что заполнится.
 *
 * @returns {{kind:string, detected:string, fields:Array, warnings:string[]}}
 */
function analyzeDocx(buf, data) {
  const { PizZip } = loadDocxLibs();
  const zip = new PizZip(buf);
  const parts = docxPartsXml(zip);
  // «Склейка» — только для ТЕГОВ: тег из шапки и тег из тела не должны
  // теряться. Разделы считаем по КАЖДОЙ части отдельно, как заполнитель:
  // иначе заголовок из `header1.xml` заражал тело при разборе и не заражал
  // при заполнении, и `analyze` расходился с `fill` (дефект F2 девятого).
  const allXml = parts.map((p) => p.xml).join('\n');
  const fields = [];
  const warnings = [];
  const hasPh = hasDocxPlaceholders(allXml);

  if (hasPh) {
    // Плейсхолдеры: собираем имена тегов из всех частей.
    const seen = new Set();
    const tagRe = /\{\{?\s*([A-Za-zА-Яа-я_][\w.А-Яа-я-]*)\s*\}?\}/g;
    let m;
    // Теги ВНУТРИ циклов: значение приходит из элемента массива, а не из корня.
    // Без этого разбор писал «тег не сопоставлен» и обещал 0 заполнимых полей,
    // а заполнитель делал 2 (дефект FAIL-1 восьмого аудита).
    //
    // Payload здесь — ПОЛНЫЕ данные (включая массивы вроде `items`), а не
    // `flatAliases`: в нём все значения строками, и массивов для циклов нет.
    // Если массива в данных нет, тег НЕ считается цикловым и попадёт в
    // unmatched с причиной (F3 девятого аудита).
    const payloadForLoops = Object.assign({}, flatAliases(data), data || {});
    const loopTags = loopTagNames(allXml, payloadForLoops);
    // Разбор обязан считать тег заполнимым ровно по тому же словарю, что и
    // подстановка (`flatAliases`). Раньше разбор звал `findField(tag)`, и
    // 16 псевдонимов (`{kpp}`, `{bik}`, `{tender_number}`) он не знал: разбор
    // показывал «заполнится 1», заполнитель делал 3 — РП видел ложную картину
    // (дефект FAIL-2 аудита).
    const aliases = flatAliases(data);
    const aliasHas = (tag) => Object.prototype.hasOwnProperty.call(aliases, tag)
      && hasValue(aliases[tag]);
    while ((m = tagRe.exec(allXml)) !== null) {
      const tag = m[1];
      if (seen.has(tag)) continue;
      seen.add(tag);
      const found = fieldMap.findField(tag);
      const aliasKey = aliasHas(tag) ? tag : null;
      const key = found ? found.key : (aliasKey || (fieldMap.DIRECT_PATHS.has(tag) ? tag : null));
      const value = key ? fieldMap.valueFor(key, data) : null;
      // Тег внутри цикла заполнится из элемента массива — ошибкой это не
      // считается, иначе разбор обещает 0 при filled=2 (FAIL-1 восьмого).
      const inLoop = loopTags.has(tag);
      const fillable = aliasHas(tag) || hasValue(value) || inLoop;
      fields.push({
        key,
        label: '{' + tag + '}',
        where: inLoop ? 'плейсхолдер (цикл)' : 'плейсхолдер',
        confidence: (found || aliasHas(tag) || inLoop) ? 'high' : 'low',
        tag,
        has_value: fillable
      });
      if (!found && !aliasHas(tag) && !inLoop) {
        warnings.push('тег {' + tag + '} не сопоставлен ни с одним полем');
      }
    }
    // Смешанный документ: теги И подписи одновременно. Разбор обязан
    // показать ОБА набора — иначе РП не узнает о пустых полях (дефект D10).
    // Но и «только теги» в чистый документ добавлять нельзя: подписи
    // внутри тегов дали бы дубли.
    const hasLabelAnchors = parts.some((p) => labeledAnchors(p.xml, data, p.name).length > 0);
    if (!hasLabelAnchors) {
      return { kind: 'docx', detected: 'placeholder', fields, warnings };
    }
  }

  // Разделы — по КАЖДОЙ части отдельно, ровно как в `fillDocxLabels`. Склейка
  // давала расхождение, когда шапка лежала в архиве раньше тела (F2).
  const anchors = [];
  for (const part of parts) anchors.push(...labeledAnchors(part.xml, data, part.name));
  for (const a of anchors) {
    const value = a.found ? fieldMap.valueFor(a.found.key, data) : null;
    // «Похоже на поле, но не точно» заполнитель пропускает (см. fillDocxLabels).
    // Разбор обязан обещать то же: иначе РП видит ✓ и ждёт подстановку, а её нет.
    const unsure = !!(a.found && a.found.confidence === 'low');
    const blocked = a.skipReason || null;
    fields.push({
      key: a.found ? a.found.key : null,
      label: a.label,
      where: a.where,
      confidence: a.found ? a.found.confidence : 'low',
      has_value: hasValue(value) && !unsure && !blocked,
      unsure,
      skip_reason: blocked,
      hint: a.hint
    });
    if (!a.found) {
      warnings.push(a.hint
        ? 'не распознано поле «' + a.label.slice(0, 60) + '»'
        : 'поле «' + a.label.slice(0, 60) + '» просит несколько значений — заполните вручную');
    } else if (unsure) {
      warnings.push('«' + a.label.slice(0, 60) + '»: похоже на «' + a.found.key
        + '», но не точно — заполнится только через mapping');
    } else if (blocked) {
      warnings.push('«' + a.label.slice(0, 60) + '»: ' + blocked + ' — заполнится вручную');
    }
  }

  return {
    kind: 'docx',
    // mixed — теги были, но есть и подписи: разбор обязан сказать это явно.
    detected: hasPh ? 'placeholder' : 'labeled',
    mixed: !!hasPh,
    fields,
    warnings
  };
}

/**
 * Заполнить docx по плейсхолдерам через docxtemplater. */
function fillDocxPlaceholders(buf, data, mapping, opts) {
  const { Docxtemplater, PizZip } = loadDocxLibs();
  const zip = new PizZip(buf);

  // ── Приведение `{{tag}}` к `{tag}` ─────────────────────────────────────
  // В формах встречаются оба вида, а иногда оба в ОДНОМ документе.
  // docxtemplater с дефолтными разделителями считает `{{` «двойным открытием»
  // и падает на «Multi error» — то есть форма с двумя стилями не заполняется
  // вообще. Приводим двойные скобки к одиночным ДО разбора: семантика та же,
  // а разбор один.
  for (const name of Object.keys(zip.files || {})) {
    if (!DOCX_TEXT_PARTS.test(name)) continue;
    const file = zip.files[name];
    if (!file || file.dir) continue;
    let xml;
    try { xml = file.asText(); } catch (_) { continue; }
  const normalized = xml.replace(/\{\{([^{}]{1,200}?)\}\}/g, '{$1}');
  // `{items.name}` внутри `{#items}` — приводим к `{name}`: иначе движок ищет
  // поле в корне, находит массив и ставит прочерк (см. normalizeLoopPaths).
  const loopFix = normalizeLoopPaths(normalized);
  if (loopFix.xml !== xml || normalized !== xml) zip.file(name, loopFix.xml);
  }

  // auto=false — РП просил не подставлять ничего, кроме явного mapping.
  // Тогда данные не кладём вовсе: все теги уйдут в прочерк и попадут в
  // warnings списком. Молчаливая автоподстановка «всё равно» была бы
  // нарушением просьбы.
  const auto = !(opts && opts.auto === false);
  // Плоские скаляры + массивы для циклов: без второй части табличная часть
  // формы (`{#items}{name}{/items}`) заполнялась прочерками.
  const payload = auto ? Object.assign(flatAliases(data), arrayAliases(data)) : {};
  // Пустые значения УБИРАЕМ, а не оставляем строкой '': docxtemplater считает
  // '' валидным значением, и в документ попадает пустое место вместо прочерка.
  // РП тогда не отличает «данных нет» от «поле развалилось». Массивы и объекты
  // не трогаем — это данные циклов, а не пустые скаляры.
  for (const k of Object.keys(payload)) {
    const v = payload[k];
    if (v && typeof v === 'object') continue;
    if (v == null || String(v).trim() === '') delete payload[k];
  }
  // Явные переопределения РП: ключ — имя тега или путь данных. Идут ПОСЛЕ
  // чистки: пустая строка отсюда — осознанное «оставить пустым».
  for (const [k, v] of Object.entries(mapping || {})) {
    if (k == null) continue;
    payload[String(k)] = v;
  }

  const allXml = docxPartsXml(zip).map((p) => p.xml).join('\n');

  // Теги ВНУТРИ циклов `{#items}…{/items}`: docxtemplater берёт их значения
  // из элемента массива, а не из корня. Если считать их «отсутствующими»,
  // отчёт говорит «в документе прочерк» при полностью заполненной табличной
  // части (дефект FAIL-4 седьмого аудита). Одноимённый тег ВНЕ цикла —
  // обычное поле и в этот набор не попадает (FAIL-5 восьмого).
  const loopTags = loopTagNames(allXml, payload);

  // Какие теги останутся без значения — честный список РП, а не «тихий прочерк».
  // Тег цикла (`{#items}`, `{/items}`) не поле: его проверяет сам docxtemplater.
  const missing = [];
  const seen = new Set();
  const tagRe = /\{\s*([A-Za-zА-Яа-я_][\w.А-Яа-я-]*)\s*\}/g;
  let tm;
  while ((tm = tagRe.exec(allXml)) !== null) {
    const tag = tm[1];
    if (seen.has(tag)) continue;
    seen.add(tag);
    const v = payload[tag];
    if (Array.isArray(v)) continue;
    // Тег внутри цикла: значение приходит из элемента — прочерка не будет.
    if (loopTags.has(tag)) continue;
    if (!hasValue(v) && !(v && typeof v === 'object')) missing.push('{' + tag + '}');
  }

  const options = {
    paragraphLoop: true,
    linebreaks: true,
    // Нет значения — прочерк, а НЕ пусто: пустая строка в заявке выглядит как
    // «забыли заполнить», прочерк — как осознанный ответ. Список таких полей
    // выше уходит РП в warnings.
    nullGetter: () => '—'
  };

  const doc = new Docxtemplater(zip, options);
  doc.render(payload);
  const out = doc.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' });
  // Какие теги реально подставились — для проверки меток при доборе подписей
  // и для отчёта РП: `fields` должен показывать, ЧТО заполнено (дефект F5).
  const rendered = [];
  const applied = [];
  for (const tag of seen) {
    if (missing.indexOf('{' + tag + '}') >= 0) continue;
    const v = payload[tag];
    if (v == null || typeof v === 'object') continue;
    const str = String(v);
    if (!str.trim()) continue;
    rendered.push(str);
    const found = fieldMap.findField(tag);
    applied.push({
      label: '{' + tag + '}',
      key: found ? found.key : tag,
      where: 'плейсхолдер',
      value: str
    });
  }
  return { buffer: out, missing, total: seen.size, rendered, applied };
}

/**
 * Заполнить docx по подписям. Меняем ТОЛЬКО символы подчёркивания внутри
 * `<w:t>`: шрифт, отступы, таблицы и нумерация остаются как в шаблоне.
 *
 * `opts.auto === false` — подставляем только явный `mapping`; всё остальное
 * попадает в warnings как «автозаполнение выключено», а не заполняется молча.
 */
/**
 * Подписи под местом подписи и печати в бланках — не поля для ввода.
 *
 * «ООО «Асгард-Сервис» — (подпись) Кудряшов О.С. (расшифровка подписи) МП»:
 * значения уже стоят, скобки лишь поясняют, что это подпись. Заполнять туда
 * нечего, и предупреждать «подпись не распознана» — ложная тревога.
 */
const SIGN_LABELS = new Set([
  'подпись', 'подписи', 'расшифровка подписи', 'расшифровка',
  'м.п.', 'мп', 'место печати', 'печать', 'дата подписания'
]);

function fillDocxLabels(buf, data, mapping, opts) {
  const { PizZip } = loadDocxLibs();
  const auto = !(opts && opts.auto === false);
  const zip = new PizZip(buf);
  let filled = 0;
  let skipped = 0;
  const warnings = [];
  const applied = [];

  for (const name of Object.keys(zip.files || {})) {
    if (!DOCX_TEXT_PARTS.test(name)) continue;
    const file = zip.files[name];
    if (!file || file.dir) continue;
    let xml;
    try { xml = file.asText(); } catch (_) { continue; }

    let changed = false;
    const paras = paragraphsOf(xml);
    // Разделы ОТКЛЮЧЕНЫ (10-й аудит): эвристика заголовков давала регресс за
    // регрессом. Принадлежность поля решается подписью (guardCustomerMismatch).
    const sections = docxSections(paras);
    // Идём с конца: замены не сдвигают индексы уже обработанных абзацев.
    for (let i = paras.length - 1; i >= 0; i -= 1) {
      const p = paras[i];
      const section = sections[i] || '';
      const blank = p.text.match(/_{2,}/);
      const hint = blank ? null : parseHint(p.text);

      // Обрабатываем только два вида мест: подчёркивание и подсказку в скобках.
      if (!blank && !hint) continue;
      // Неоднозначную подсказку («(наименование, ИНН)») не трогаем: одно
      // значение вместо двух — это не заполнение, а порча формы.
      if (hint && hint.ambiguous) {
        skipped += 1;
        warnings.push('«(' + hint.inner.slice(0, 60) + ')»: подсказка просит несколько значений — заполните вручную');
        continue;
      }

      const label = blank
        ? p.text.slice(0, blank.index).replace(/[\s:.\-–—]+$/, '').trim()
        : hint.inner;
      if (!label || label.length > 120) continue;

      // Дефект Н6б (23.11.2026): `(подпись)` и `(расшифровка подписи)` в бланке —
      // это НЕ поля для заполнения, а подписи к месту, куда docxtemplater уже
      // подставил значение (шаблон obs-letter: «ООО «Тест» — (подпись)
      // Кудряшов О.С. (расшифровка подписи) МП»). Заполнитель видел в них
      // пустые поля и писал РП «подпись не распознана, значение не
      // подставлено», хотя значение в документе стоит. Ложная тревога дороже
      // пропуска: РП идёт править то, что уже правильно.
      //
      // Список узкий и точный: только реальные реквизиты подписи и печати,
      // а не любое слово в скобках — иначе перестали бы заполняться поля
      // вроде «(наименование организации)».
      if (!blank && hint && SIGN_LABELS.has(hint.inner.toLowerCase())) continue;

      // Дефект Н6: в смешанном документе после docxtemplater метка может
      // содержать уже подставленное значение — «Предмет: {tender_title}
      // Срок: ______» превращается в «Предмет: Уборка Срок».
      //
      // Резолвим ТОЙ ЖЕ функцией, что разбор (`resolveLabelField`): это
      // единственный способ гарантировать инвариант «разбор == заполнение».
      const resolved = resolveLabelField(label, p.text);
      if (resolved.blocked) {
        skipped += 1;
        warnings.push('«' + label.slice(0, 60) + '»: после подстановки метка не распознаётся '
          + 'однозначно — заполните вручную');
        continue;
      }
      const matchLabel = resolved.matchLabel;
      const found = resolved.found;
      const override = pickMapping(mapping, label, found && found.key)
        || pickMapping(mapping, matchLabel, found && found.key);

      // Блок заказчика: наши реквизиты туда не пишем. Тот же принцип, что в
      // xlsx (FAIL-5) — в docx его не было вовсе (FAIL-8 восьмого аудита).
      if (section === 'customer' && override == null
        && found && String(found.key).startsWith('company.')) {
        skipped += 1;
        warnings.push('«' + label.slice(0, 60) + '»: раздел «о заказчике», '
          + 'а поле наше (' + found.key + ') — заполните вручную');
        continue;
      }

      // Низкая уверенность — подпись лишь СОДЕРЖИТ слово поля («Юридическое
      // лицо – Участник конкурентного отбора №»). Автоподстановка туда не
      // годится: одно неверное значение в доверенности дороже ручной правки.
      // Явный mapping от РП — другое дело, он решил сам.
      if (found && found.confidence === 'low' && override == null) {
        skipped += 1;
        warnings.push('«' + label.slice(0, 60) + '»: подпись похожа на поле «'
          + found.key + '», но не точно — заполните вручную или укажите mapping');
        continue;
      }

      const value = override != null ? override
        : (auto && found ? fieldMap.valueFor(found.key, data) : null);

      if (!found && override == null) {
        skipped += 1;
        warnings.push('«' + label.slice(0, 60) + '»: подпись не распознана, значение не подставлено');
        continue;
      }
      if (!hasValue(value)) {
        skipped += 1;
        // Разные причины — разные действия РП: «нет в данных» он идёт
        // дополнять в карточку, «автозаполнение выключено» — просто включает.
        warnings.push('«' + label.slice(0, 60) + '»: ' + (!auto && !override
          ? 'автозаполнение выключено, нужно значение вручную'
          : 'в данных нет значения для ' + (found ? found.key : 'поля')));
        continue;
      }

      // Для места под значение проверяем АБЗАЦ, а не отдельный run: два
      // подчёркивания в одном абзаце — это два поля, одно значение там
      // молча сотрёт второе; текст до или после линии — уже заполненное
      // поле. Абзацная проверка закрывает оба случая (дефекты D5, Н1, Н2).
      if (blank) {
        const why = blankSlotReason(p.text);
        if (why) {
          skipped += 1;
          warnings.push('«' + label.slice(0, 60) + '»: ' + why + ' — не перезаписываю');
          continue;
        }
      }

      const replaced = blank
        ? replaceFirstBlank(p.xml, String(value))
        : replaceParagraphText(p.xml, String(value));
      if (!replaced.ok) {
        skipped += 1;
        warnings.push('«' + label.slice(0, 60) + '»: место под значение разбито на части '
          + 'форматированием Word — заполните вручную');
        continue;
      }
      const nextXml = xml.slice(0, p.index) + replaced.xml + xml.slice(p.index + p.xml.length);
      if (nextXml !== xml) {
        xml = nextXml;
        changed = true;
        filled += 1;
        applied.push({
          label,
          key: found ? found.key : '(mapping)',
          // Состав записи един для docx и xlsx: {label, key, where, value}.
          // Без `where` РП не видит, в каком абзаце подставлено (FAIL-4).
          where: name + ' · ' + (blank ? 'линия' : 'подсказка'),
          value: String(value)
        });
      }
    }

    if (changed) zip.file(name, xml);
  }

  if (!filled && !skipped) {
    return {
      ok: false,
      error: 'в документе нет ни плейсхолдеров {…}, ни мест «подпись: ______», '
        + 'ни подсказок в скобках «(должность полностью)» — это не форма для заполнения'
    };
  }
  return {
    ok: true,
    buffer: zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' }),
    filled,
    skipped,
    warnings,
    applied
  };
}

/**
 * Метка в одной ячейке уже содержит значение: «ИНН 7705035951»,
 * «Заказчик: ПАО «Т Плюс»».
 *
 * Признак: после распознанной ПОДПИСИ стоит непустой текст, который не
 * является частью самой подписи. Подчёркивания — место под значение, а не
 * заполненность. Возвращает true — писать справа нельзя, иначе в строке
 * окажутся два значения (дефект FAIL-3 аудита).
 */
function xlsxLabelFilled(text, found) {
  const t = String(text == null ? '' : text).trim();
  if (!t) return false;
  // Линия подчёркивания — это место под значение, а не заполненность.
  const noBlanks = t.replace(new RegExp(BLANK_RE.source, 'g'), ' ').replace(/\s+/g, ' ').trim();
  if (!noBlanks) return false;

  // Пояснение в скобках — часть ПОДПИСИ, а не значение: «КПП (9 цифр)»,
  // «ОГРН (13 знаков)», «Заказчик (полное наименование)». Без этого остаток
  // «9 цифр» считался значением, и поле молча пропускалось (дефект FAIL-3).
  const withoutHints = noBlanks.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (!withoutHints) return false;

  // Опорная точка — сама подпись поля, а не двоеточие: «Заказчик: ПАО» и
  // «ИНН 7705035951» дают один и тот же ответ.
  const n = fieldMap.normLabel(withoutHints);
  const syn = found && found.matched ? fieldMap.normLabel(found.matched) : '';
  if (syn) {
    const at = n.indexOf(syn);
    if (at >= 0) {
      const rest = n.slice(0, at) + ' ' + n.slice(at + syn.length);
      if (rest.replace(/[\s:,.«»"'()№\-–—]/g, '').length > 0) return true;
      return false;
    }
  }
  // Подписи в словаре нет — смотрим на двоеточие.
  const colon = withoutHints.lastIndexOf(':');
  if (colon >= 0) {
    return withoutHints.slice(colon + 1).replace(/\s/g, '').length > 0;
  }
  return false;
}

/** Явное значение из mapping по подписи или по пути данных. */
function pickMapping(mapping, label, key) {
  if (!mapping || typeof mapping !== 'object') return null;
  const n = fieldMap.normLabel(label);
  for (const [k, v] of Object.entries(mapping)) {
    if (k == null) continue;
    if (fieldMap.normLabel(k) === n) return v;
    if (key && String(k) === key) return v;
  }
  return null;
}

/**
 * Минимальная длина линии подчёркивания. Два символа, а не три:
 *   • Word режет линию на короткие run («__» + «_______») — F2;
 *   • но одиночный «_» — это ЧАСТЬ ИМЕНИ в метке («company_inn», «bank_bik»),
 *     а не линия. При пороге 1 текст метки обрезался молча (FAIL-1 аудита).
 */
const BLANK_MIN = 2;

/** Регулярка линии: от BLANK_MIN подчёркиваний подряд. */
const BLANK_RE = new RegExp('_{' + BLANK_MIN + ',}');

/**
 * Причина, по которой абзац НЕ является чистым местом под значение.
 *
 * Три состояния, которые нельзя перепутать:
 *   • одно подчёркивание в конце абзаца → можно писать;
 *   • несколько подчёркиваний в абзаце («ИНН: ___ КПП: ___») → отказ: одно
 *     значение на два места молча сотрёт второе (дефект Н1 аудита);
 *   • до линии уже есть текст («Заказчик: ООО Ромашка ___») или после неё
 *     («______ ООО Ромашка») → поле заполнено, дописывать нельзя (D5 и Н2).
 *
 * @param {string} paragraphText — полный текст абзаца
 * @returns {string|null} причина отказа или null
 */
function blankSlotReason(paragraphText) {
  const text = String(paragraphText == null ? '' : paragraphText);
  const all = text.match(new RegExp(BLANK_RE.source, 'g')) || [];
  if (!all.length) return 'нет места под значение';
  // Абзац с тегом и линией: после docxtemplater метка «Предмет: <значение>
  // Срок» уже не распознаётся — честнее заполнить такое вручную, чем
  // подставить значение чужого поля (дефекты Н6 и F6).
  if (/\{[A-Za-zА-Яа-я_][\w.А-Яа-я-]*\}/.test(text)) {
    return 'в абзаце есть тег {…} и место под значение — заполните вручную';
  }
  if (all.length > 1) {
    return 'в абзаце несколько мест под значение (' + all.length + ') — заполните вручную';
  }
  const at = text.search(BLANK_RE);
  const after = text.slice(at + all[0].length).replace(/[_\s]/g, '');
  if (after) return 'после места под значение уже есть текст';
  // Всё, что стоит после последнего двоеточия ПЕРЕД линией, — уже значение,
  // а не подпись: «Заказчик: ООО Ромашка ___» заполнено, «Заказчик: ___» нет.
  const before = text.slice(0, at);
  const colon = before.lastIndexOf(':');
  if (colon >= 0) {
    const tail = before.slice(colon + 1).replace(/[_\s]/g, '');
    if (tail) return 'поле уже заполнено';
  }
  return null;
}

/**
 * Заменить ЕДИНСТВЕННОЕ место подчёркивания в абзаце на значение.
 *
 * Линия может быть разрезана Word'ом на несколько `<w:t>` — это ОДНО место:
 * в полном тексте абзаца подчёркивания идут подряд. Заменяем в первом run,
 * остальные вычищаем, чтобы не осталось хвоста «________».
 */
function replaceFirstBlank(paragraphXml, value) {
  const tRe = /(<w:t(?:\s[^>]*)?>)([\s\S]*?)(<\/w:t>)/g;
  let m;
  const runs = [];
  while ((m = tRe.exec(paragraphXml)) !== null) {
    runs.push({ index: m.index, len: m[0].length, open: m[1], close: m[3], text: xmlDecode(m[2]) });
  }
  if (!runs.length) return { ok: false, xml: paragraphXml };

  // Ищем линию в ПОЛНОМ тексте абзаца и определяем, какие run её покрывают.
  // Word режет линию как угодно: «__»+«__», «_»+«_»+«_», «Заказчик: ___»+«___».
  // Работа по отдельному run давала либо мусор «__» (F2), либо отказ на линии
  // из однобуквенных run (T14), либо обрезку имени метки «company_inn»
  // (FAIL-1). По полному тексту все три случая различаются корректно.
  const full = runs.map((r) => r.text).join('');
  const hit = full.match(BLANK_RE);
  if (!hit) return { ok: false, xml: paragraphXml };
  const start = hit.index;
  const end = start + hit[0].length;

  // Оффсеты run в полном тексте.
  const spans = [];
  let off = 0;
  for (const r of runs) {
    spans.push({ run: r, from: off, to: off + r.text.length });
    off += r.text.length;
  }

  let out = '';
  let cursor = 0;
  let placed = false;
  for (const sp of spans) {
    const r = sp.run;

    // Пересечение run с линией. Run ВНЕ линии не трогаем вообще: его текст
    // должен остаться в абзаце. Раньше курсор сдвигался ДО этой проверки, и
    // все run до линии (метка «Заказчик: ») вырезались из документа —
    // `integrity_ok=true` при потерянной подписи поля (дефект FAIL-1 аудита).
    const overlapFrom = Math.max(sp.from, start);
    const overlapTo = Math.min(sp.to, end);
    if (overlapFrom >= overlapTo) continue;

    out += paragraphXml.slice(cursor, r.index);
    cursor = r.index + r.len;

    const localFrom = overlapFrom - sp.from;
    const localTo = overlapTo - sp.from;
    const beforeLine = r.text.slice(0, localFrom);
    const afterLine = r.text.slice(localTo);

    if (!placed) {
      // Первый затронутый run: текст до линии + значение.
      out += r.open + xmlEncode(beforeLine + value) + r.close;
      placed = true;
    } else {
      // Следующие куски линии — только убираем подчёркивания, прочий текст
      // сохраняем (там может быть пояснение).
      out += r.open + xmlEncode(beforeLine + afterLine) + r.close;
    }
  }
  out += paragraphXml.slice(cursor);
  return placed ? { ok: true, xml: out } : { ok: false, xml: paragraphXml };
}

// ═══════════════════════════════════════════════════════════════════════════
// XLSX
// ═══════════════════════════════════════════════════════════════════════════

/** Ссылка вида «A5» → {row, col} (1-базовые). */
function parseAddr(addr) {
  const m = String(addr || '').match(/^([A-Z]+)(\d+)$/);
  if (!m) return null;
  let col = 0;
  for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { row: Number(m[2]), col };
}

/** {row, col} → «B5». */
function colName(n) {
  let s = '';
  let x = Number(n) || 0;
  while (x > 0) {
    const r = (x - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    x = Math.floor((x - 1) / 26);
  }
  return s;
}

/**
 * Карта объединений листа: адрес → диапазон {top,left,bottom,right,master}.
 * Нужна, чтобы писать в ГЛАВНУЮ ячейку: значение в подчинённую ExcelJS теряет.
 */
function mergeMap(ws) {
  const map = new Map();
  const ranges = (ws.model && Array.isArray(ws.model.merges)) ? ws.model.merges : [];
  for (const raw of ranges) {
    const parts = String(raw).split(':');
    if (parts.length !== 2) continue;
    const a = parseAddr(parts[0]);
    const b = parseAddr(parts[1]);
    if (!a || !b) continue;
    const rng = {
      top: Math.min(a.row, b.row), bottom: Math.max(a.row, b.row),
      left: Math.min(a.col, b.col), right: Math.max(a.col, b.col)
    };
    rng.master = colName(rng.left) + rng.top;
    for (let r = rng.top; r <= rng.bottom; r += 1) {
      for (let c = rng.left; c <= rng.right; c += 1) {
        map.set(colName(c) + r, rng);
      }
    }
  }
  return map;
}

/**
 * Ячейка — главная в своём объединении?
 *
 * ExcelJS при обходе отдаёт ОДИН И ТОТ ЖЕ текст для всех ячеек объединения
 * (B3 показывает значение A3). Без этой проверки «Заказчик» в A3:B3
 * распознаётся дважды, второй раз упирается в уже занятую C3 и уходит в
 * «справа нет места». Это не ошибка данных, а дубль от объединения.
 */
function isMasterCell(rng, cell) {
  if (!rng) return true;
  return String(cell.address) === rng.master;
}

/**
 * Куда писать значение для xlsx-ячейки: в саму ячейку (inline) или справа.
 * Одна функция на разбор и заполнение — иначе они расходятся (дефект D9).
 */
function xlsxWriteTarget(ws, cell, rng, merges) {
  const text = cellText(cell).trim();
  if (/_{2,}/.test(text)) {
    const master = rng ? colName(rng.left) + rng.top : cell.address;
    return { address: master, mode: 'inline', merge: rng };
  }
  const col = rng ? rng.right + 1 : cell.col + 1;
  const rowNum = rng ? rng.top : cell.row;
  const addr = colName(col) + rowNum;
  const tgtMerge = merges.get(addr) || null;
  const master = tgtMerge ? colName(tgtMerge.left) + tgtMerge.top : addr;
  return { address: master, mode: 'cell', merge: tgtMerge };
}

/**
 * Причина, по которой поле НЕ заполнится автоматически. `null` — заполнится.
 *
 * Общий фильтр для `analyzeXlsx` и `fillXlsx`: разбор обязан обещать ровно
 * то, что сделает заполнитель (дефект D9 аудита).
 *
 * @returns {string|null}
 */
function xlsxSkipReason(ws, cell, rng, merges, found, text, section) {
  if (isMultiValueHint(text)) return 'подсказка просит несколько значений';
  // Раздел «о заказчике» + наше поле: не пишем наши реквизиты в графу
  // заказчика (дефект FAIL-5 седьмого аудита).
  //
  // Фильтр «раздел о заказчике» УБРАН (10-й аудит): эвристика заголовков
  // глушила блоки анкет и пускала наши реквизиты в графу заказчика в
  // зависимости от формулировки. Принадлежность решает подпись —
  // `guardCustomerMismatch` в form-field-map.
  if (found && found.confidence === 'low') return 'подпись похожа на поле, но не точно';
  // Метка УЖЕ содержит значение: «ИНН 7705035951», «Заказчик: ПАО «Т Плюс»».
  // Формы кладут метку и значение в одну ячейку, и запись справа давала два
  // разных значения в строке (дефект FAIL-3 аудита). Признак — после
  // двоеточия (или после самой метки) стоит непустой текст без линии.
  const inline = inlineSlotReason(text);
  if (inline && inline !== 'нет места под значение') return inline;
  if (xlsxLabelFilled(text, found)) return 'метка уже содержит значение';
  const target = xlsxWriteTarget(ws, cell, rng, merges);
  if (!target.address) return 'справа нет свободной ячейки';
  const targetCell = ws.getCell(target.address);
  if (isFormula(targetCell)) return 'ячейка занята формулой';
  if (target.mode === 'inline') {
    const why = inlineSlotReason(cellText(targetCell));
    if (why) return why;
    return null;
  }
  const current = cellText(targetCell);
  if (!isBlankish(current)) return 'уже заполнено («' + current.slice(0, 40) + '»)';
  return null;
}

/** Текст ячейки как строка (формулы и числа не считаются подписью). */
function cellText(cell) {
  if (!cell) return '';
  const v = cell.value;
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v instanceof Date) return '';
  if (v.richText) return v.richText.map((x) => x.text || '').join('');
  if (v.text != null) return String(v.text);
  if (v.formula || v.sharedFormula) return '';
  if (v.result != null) return String(v.result);
  return '';
}

/** Пустое место под значение: ничего, «___», «…», «-». */
function isBlankish(s) {
  const t = String(s == null ? '' : s).trim();
  if (!t) return true;
  return /^[_\-–—.·…\s]+$/.test(t) || /^\{\{?[\w.А-Яа-я-]+\}?\}$/.test(t);
}

/**
 * Место под значение ВНУТРИ самой ячейки: «Заказчик: ________».
 *
 * Возвращает причину отказа, если заполнять нельзя:
 *   • подчёркивания нет → это не место под значение;
 *   • после подчёркиваний уже есть текст («____ ООО Ромашка») → заполнено.
 *
 * Раньше `fillXlsx` считал такую ячейку «уже заполненной» по одному признаку
 * непустоты, а `analyzeXlsx` обещал ✓ (дефект D9 аудита: разбор расходился
 * с заполнителем).
 */
function inlineSlotReason(text) {
  const t = String(text == null ? '' : text);
  const m = t.match(/_{2,}/);
  if (!m) return 'нет места под значение';
  const tail = t.slice(m.index + m[0].length).replace(/[_\s]/g, '');
  if (tail) return 'после подчёркивания уже вписан текст';
  return null;
}

/**
 * Ячейка-подсказка, которая просит НЕСКОЛЬКО значений:
 * `(сокращенное наименование Участника, ИНН)`.
 *
 * Подставить одно значение вместо двух — значит молча потерять второе
 * (в ячейке осталось бы «ООО Асгард-Сервис» без ИНН, и форма выглядела бы
 * заполненной). Поэтому такие ячейки не заполняются автоматически никогда —
 * только через явный mapping, где РП сам решил, что писать.
 */
function isMultiValueHint(text) {
  const t = String(text == null ? '' : text).trim();
  const m = t.match(/^\(([^()]{2,200})\)$/);
  if (!m) return false;
  return /[,;]|\sи\s/i.test(m[1]);
}

/** Ячейка уже занята формулой — её трогать нельзя. */
function isFormula(cell) {
  const v = cell && cell.value;
  return !!(v && typeof v === 'object' && (v.formula || v.sharedFormula));
}

/**
 * Разбор xlsx-формы.
 * @returns {{kind:string, detected:string, fields:Array, warnings:string[]}}
 */
function analyzeXlsx(workbook, data) {
  const fields = [];
  const warnings = [];
  workbook.eachSheet((ws) => {
    const merges = mergeMap(ws);
    ws.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        const text = cellText(cell).trim();
        if (!text || text.length > 200) return;
        // Ячейка-подпись: короткая, без цифр-сумм, оканчивается двоеточием
        // или является чистым названием поля.
        const looksLabel = text.length <= 90;
        if (!looksLabel) return;
        const found = fieldMap.findField(text, rowText(row));
        const rng = merges.get(cell.address) || null;
        // Объединение отдаёт один текст на все свои ячейки — берём только
        // главную, иначе поле считается дважды (см. isMasterCell).
        if (!isMasterCell(rng, cell)) return;
        if (!found) {
          // Похоже на подпись, но не распознано. Раньше такая ячейка молча
          // исчезала: `total=0, unmatched=[]`, а `fill` отвечал «это не
          // форма» — РП не знал, что в книге есть нераспознанное поле
          // (дефект FAIL-2 седьмого аудита).
          //
          // Признак подписи шире двоеточия: короткая фраза без цифр-сумм
          // («Код по ОКПО», «Номер лота», «Страна регистрации») — тоже
          // подпись. Иначе такие поля исчезали молча (FAIL-7 восьмого).
          const looksSignature = /:$/.test(text) || /\([^)]*\)/.test(text)
            || (text.length <= 40 && !/\d{4,}/.test(text) && !/_{2,}/.test(text)
              && /^[А-ЯЁA-Z]/.test(text));
          if (looksSignature) {
            fields.push({
              key: null,
              label: text,
              where: 'лист «' + ws.name + '», ' + cell.address,
              confidence: 'low',
              has_value: false,
              skip_reason: 'подпись не сопоставлена ни с одним полем',
              target: targetAddress(ws, cell, rng, merges)
            });
            warnings.push('лист «' + ws.name + '» ' + cell.address + ': подпись «'
              + text.slice(0, 60) + '» не распознана');
          }
          return;
        }
        // Низкую уверенность раньше ВЫБРАСЫВАЛИ молча (до попадания в fields),
        // и поле исчезало из разбора без единого warning — РП не знал, что
        // форма содержит нераспознанное поле (дефекты FAIL-2, FAIL-3). Теперь
        // показываем его как «заполнить вручную».
        const value = fieldMap.valueFor(found.key, data);
        // Один фильтр на разбор и заполнение: если заполнитель это поле
        // пропустит, разбор не имеет права показать ✓ (дефект D9 аудита).
        const skipReason = xlsxSkipReason(ws, cell, rng, merges, found, text,
          sectionContext(ws, cell).text);
        fields.push({
          key: found.key,
          label: text,
          where: 'лист «' + ws.name + '», ' + cell.address,
          confidence: found.confidence,
          has_value: hasValue(value) && !skipReason,
          multi_value: isMultiValueHint(text),
          unsure: found.confidence === 'low',
          skip_reason: skipReason,
          target: targetAddress(ws, cell, rng, merges)
        });
      });
    });
  });
  return { kind: 'xlsx', detected: 'labeled', fields, warnings };
}

/** Конкатенация текста строки — контекст для «ИНН» без уточнения. */
function rowText(row) {
  const parts = [];
  row.eachCell({ includeEmpty: false }, (c) => {
    const t = cellText(c).trim();
    if (t) parts.push(t);
  });
  return parts.join(' ');
}

/**
 * Раздел ячейки xlsx — ОТКЛЮЧЕНО (10-й аудит).
 *
 * Эвристика «заголовок блока» не оправдалась: она глушила целые блоки анкет
 * и, наоборот, пускала наши реквизиты в графу заказчика — в зависимости от
 * формулировки заголовка. Принадлежность поля заказчику решается по ПОДПИСИ
 * (guardCustomerMismatch), это проверяемо и не зависит от вёрстки.
 *
 * @returns {{kind:string, text:string}} всегда пустой раздел
 */
function sectionContext() {
  return { kind: '', text: '' };
}

/**
 * Куда писать значение.
 *
 *  • подпись в A5, справа пусто → B5;
 *  • A5:B5 объединены → C5 (сразу после объединения);
 *  • подпись со «_______» в самой ячейке → эта же ячейка (правим текст).
 * @returns {{address:string, mode:'cell'|'inline', merge:object|null}}
 */
function targetAddress(ws, cell, rng, merges) {
  const base = xlsxWriteTarget(ws, cell, rng, merges);
  if (base.mode === 'inline' || !base.address) return base;
  const target = ws.getCell(base.address);
  const targetText = cellText(target);
  if (!isBlankish(targetText) || isFormula(target)) {
    // Справа уже есть данные. Это может быть заполненная заявка или чужая
    // колонка с примечанием. Молча искать «свободное место правее» нельзя:
    // значение уедет в случайный столбец и разъедется с подписью. Честно
    // пропускаем поле — РП допишет сам.
    return { address: '', mode: 'none', merge: null };
  }
  return { address: base.address, mode: 'cell', merge: base.merge };
}

/**
 * Заполнить xlsx. Стили не трогаем: пишем только `cell.value`.
 *
 * @returns {{ok:boolean, buffer?:Buffer, filled:number, skipped:number,
 *            warnings:string[], applied:Array, error?:string}}
 */
function fillXlsx(workbook, data, mapping, opts) {
  const auto = !(opts && opts.auto === false);
  let filled = 0;
  let skipped = 0;
  const warnings = [];
  const applied = [];

  workbook.eachSheet((ws) => {
    const merges = mergeMap(ws);
    const hits = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        const text = cellText(cell).trim();
        if (!text || text.length > 200) return;
        if (text.length > 90) return;
        const found = fieldMap.findField(text, rowText(row));
        if (!found) return;
        // Объединение отдаёт один текст на все ячейки — берём главную.
        // Низкую уверенность НЕ выбрасываем: фильтр `xlsxSkipReason` ниже
        // сам скажет «подпись похожа на поле, но не точно» — с причиной,
        // а не молчанием (FAIL-2/FAIL-3).
        const rng = merges.get(cell.address) || null;
        if (!isMasterCell(rng, cell)) return;
        // Контекст = строка + заголовок раздела. «Сведения о заказчике» выше
        // меняет принадлежность полей «Адрес/КПП/Наименование организации»:
        // без него наши реквизиты уезжали в блок заказчика (FAIL-5).
        const section = sectionContext(ws, cell);
        hits.push({ cell, text, found, section, context: rowText(row) + ' ' + section.text });
      });
    });

    for (const hit of hits) {
      const rng = merges.get(hit.cell.address) || null;
      const target = targetAddress(ws, hit.cell, rng, merges);
      const override = pickMapping(mapping, hit.text, hit.found.key);

      // Блок заказчика: наши реквизиты туда не пишем. Признак — заголовок
      // раздела «Сведения о заказчике» и путь `company.*` у найденного поля.
      // Пустое поле лучше наших КПП/адреса в графе заказчика (FAIL-5).
      const sectionCustomer = hit.section && hit.section.kind === 'customer';
      if (sectionCustomer && override == null && String(hit.found.key).startsWith('company.')) {
        skipped += 1;
        warnings.push('«' + hit.text.slice(0, 60) + '» (' + ws.name + '!' + hit.cell.address
          + '): раздел «' + String(hit.section.text).slice(0, 40) + '», а поле наше ('
          + hit.found.key + ') — заполните вручную');
        continue;
      }

      // Подсказка просит два значения — автоподстановка запрещена (см.
      // isMultiValueHint). Явный mapping — решение РП, его уважаем.
      if (isMultiValueHint(hit.text) && override == null) {
        skipped += 1;
        warnings.push('«' + hit.text.slice(0, 60) + '» (' + ws.name + '!' + hit.cell.address
          + '): подсказка просит несколько значений — заполните вручную');
        continue;
      }

      // Низкая уверенность — «Заказчик закупки № 123 по лоту 5» тоже содержит
      // слово «заказчик». Автоподстановка туда пишет данные в неправильное
      // место; такое поле проходит только через явный mapping.
      if (hit.found.confidence === 'low' && override == null) {
        skipped += 1;
        warnings.push('«' + hit.text.slice(0, 60) + '» (' + ws.name + '!' + hit.cell.address
          + '): подпись похожа на «' + hit.found.key + '», но не точно — '
          + 'заполните вручную или укажите mapping');
        continue;
      }

      // Тот же фильтр, что в разборе (`xlsxSkipReason`). Без него форма
      // «ИНН 7705035951» получала второй ИНН справа, хотя разбор честно
      // показывал «метка уже содержит значение» (дефект FAIL-3 аудита).
      const skipReason = xlsxSkipReason(ws, hit.cell, rng, merges, hit.found, hit.text,
        hit.section ? hit.section.text : '');
      if (skipReason && override == null) {
        skipped += 1;
        warnings.push('«' + hit.text.slice(0, 60) + '» (' + ws.name + '!' + hit.cell.address
          + '): ' + skipReason + ' — не трогаю');
        continue;
      }

      const value = override != null ? override
        : (auto ? fieldMap.valueFor(hit.found.key, data) : null);

      if (!hasValue(value)) {
        skipped += 1;
        warnings.push('«' + hit.text.slice(0, 60) + '» (' + ws.name + '!' + hit.cell.address
          + '): ' + (!auto && !override
            ? 'автозаполнение выключено, нужно значение вручную'
            : 'нет данных для ' + hit.found.key));
        continue;
      }
      if (!target.address) {
        skipped += 1;
        warnings.push('«' + hit.text.slice(0, 60) + '» (' + ws.name + '!' + hit.cell.address
          + '): справа нет свободной ячейки — заполните вручную');
        continue;
      }

      const cell = ws.getCell(target.address);
      const str = String(value);
      if (target.mode === 'inline') {
        // Место под значение — в той же ячейке. Проверяем, что места ДЕЙСТВИТЕЛЬНО
        // свободны (одна линия подчёркивания). Меняем только текст: заливка,
        // рамка и выравнивание принадлежат ячейке, а не тексту.
        const why = inlineSlotReason(cellText(cell));
        if (why) {
          skipped += 1;
          warnings.push(ws.name + '!' + target.address + ': ' + why
            + ' — не перезаписываю');
          continue;
        }
        // `String.replace` трактует `$` в строке замены: `$&` подставляет саму
        // находку (линию), `$$` → `$`, `` $` `` / `$'` → префикс/суффикс. Из-за
        // этого значение с долларом оставляло в ячейке ЛИНИЮ при filled=1 и
        // integrity_ok=true (дефект FAIL-3 седьмого аудита). Заменяем через
        // функцию — она возвращает строку буквально, без шаблонных $-паттернов.
        cell.value = cellText(cell).replace(/_{2,}/, () => str);
      } else {
        // Обычная ячейка справа: формулу и уже вписанное значение не трогаем.
        if (isFormula(cell)) {
          skipped += 1;
          warnings.push(ws.name + '!' + target.address + ': ячейка занята формулой — не трогаю');
          continue;
        }
        const current = cellText(cell);
        if (!isBlankish(current)) {
          skipped += 1;
          warnings.push(ws.name + '!' + target.address + ': уже заполнено («'
            + current.slice(0, 40) + '») — не перезаписываю');
          continue;
        }
        cell.value = str;
      }
      filled += 1;
      applied.push({
        label: hit.text,
        key: hit.found.key,
        where: ws.name + '!' + target.address,
        value: str
      });
    }
  });

  if (!filled && !skipped) {
    return {
      ok: false,
      error: 'в книге нет ячеек с узнаваемыми подписями полей '
        + '(Заказчик, ИНН участника, БИК и т.п.) — это не форма для заполнения',
      filled: 0, skipped: 0, warnings, applied
    };
  }
  return { ok: true, filled, skipped, warnings, applied };
}

// ═══════════════════════════════════════════════════════════════════════════
// ПРОВЕРКА РЕЗУЛЬТАТА (доказательство, а не обещание)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Сверить стили xlsx до/после.
 * Сравниваем то, что реально может «съехать»: заливка, границы, шрифт,
 * выравнивание, формат числа, объединения. Значения не сравниваем — их
 * изменение и есть работа.
 *
 * ── Про шум ExcelJS ──────────────────────────────────────────────────────
 * Простой `load → writeBuffer` БЕЗ единой правки меняет тысячи описаний
 * стилей: библиотека нормализует наследуемые свойства (на реальной форме
 * ЮНИПРО — 8676 «изменений» на 5 листах). Поэтому сравнивать результат с
 * ИСХОДНИКОМ бессмысленно: проверка всегда красная. Сравнивать надо с
 * КОНТРОЛЬНЫМ roundtrip — тогда видно ровно наши правки (см.
 * `verifyXlsxStylesVsBaseline`).
 */
async function verifyXlsxStyles(before, after) {
  const ExcelJS = require('exceljs');
  const a = new ExcelJS.Workbook();
  const b = new ExcelJS.Workbook();
  await a.xlsx.load(before);
  await b.xlsx.load(after);

  const snapshot = (wb) => {
    const sheets = {};
    wb.eachSheet((ws) => {
      const cells = {};
      ws.eachRow({ includeEmpty: false }, (row) => {
        row.eachCell({ includeEmpty: false }, (cell) => {
          const s = cell.style || {};
          cells[cell.address] = JSON.stringify({
            fill: s.fill || null,
            border: s.border || null,
            font: s.font || null,
            alignment: s.alignment || null,
            numFmt: s.numFmt || null
          });
        });
      });
      sheets[ws.name] = {
        merges: ((ws.model && ws.model.merges) || []).slice().sort(),
        cells
      };
    });
    return sheets;
  };

  const sa = snapshot(a);
  const sb = snapshot(b);
  const problems = [];

  const namesA = Object.keys(sa).sort();
  const namesB = Object.keys(sb).sort();
  if (JSON.stringify(namesA) !== JSON.stringify(namesB)) {
    problems.push('состав листов изменился: ' + namesA.join(',') + ' → ' + namesB.join(','));
  }
  for (const name of namesA) {
    const A = sa[name];
    const B = sb[name];
    if (!A || !B) continue;
    if (JSON.stringify(A.merges) !== JSON.stringify(B.merges)) {
      problems.push('лист «' + name + '»: изменились объединения ячеек');
    }
    for (const addr of Object.keys(A.cells)) {
      if (!B.cells[addr]) {
        problems.push('лист «' + name + '»: пропала ячейка ' + addr);
        continue;
      }
      if (A.cells[addr] !== B.cells[addr]) {
        problems.push('лист «' + name + '»!' + addr + ': стиль ячейки изменился');
      }
    }
  }
  return { ok: problems.length === 0, problems, sheets_before: namesA.length };
}

/**
 * Снимок стилей книги: лист → { merges, cells: адрес → JSON(стиль) }.
 * Вынесено отдельно, чтобы сравнивать ДВА готовых буфера (результат и
 * контрольный roundtrip), не загружая исходник третий раз.
 */
async function styleSnapshot(buf) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const out = {};
  /** Потолок обхода: книга с оформлением в строке 1048576 иначе съест гигабайты. */
  const MAX_ROWS = 5000;
  const MAX_COLS = 200;
  wb.eachSheet((ws) => {
    const cells = {};
    // includeEmpty: true — иначе пустая, но ОФОРМЛЕННАЯ ячейка (границы,
    // заливка — типичное «место под значение») в снимок не попадала, и
    // проверка «стили целы» становилась зелёной при реальной порче (Н3).
    //
    // Обход ОГРАНИЧЕН: `rowCount` у книг заказчика бывает 1 048 576 из-за
    // оформления в самом низу, и полный проход даёт OOM (дефект F4 аудита).
    // 5000×200 с запасом покрывает формы заявок; остальное — не форма.
    const rowCount = Math.min(ws.rowCount || 0, MAX_ROWS);
    const colCount = Math.min(ws.columnCount || 0, MAX_COLS);
    const truncated = (ws.rowCount || 0) > MAX_ROWS || (ws.columnCount || 0) > MAX_COLS;
    for (let r = 1; r <= rowCount; r += 1) {
      for (let c = 1; c <= colCount; c += 1) {
        const cell = ws.getCell(r, c);
        const s = cell.style || {};
        // Ячейка без значения И без единого стиля — шум, не сравниваем.
        const hasValue = cell.value != null;
        const hasStyle = !!(s.fill || s.border || s.font || s.alignment || s.numFmt);
        if (!hasValue && !hasStyle) continue;
        cells[cell.address] = JSON.stringify({
          fill: s.fill || null,
          border: s.border || null,
          font: s.font || null,
          alignment: s.alignment || null,
          numFmt: s.numFmt || null
        });
      }
    }
    out[ws.name] = {
      merges: ((ws.model && ws.model.merges) || []).slice().sort(),
      cells,
      truncated
    };
  });
  return out;
}

/**
 * Сверить стили результата с КОНТРОЛЬНЫМ roundtrip исходника.
 *
 * Контроль = тот же файл, прогнанный через ExcelJS load→writeBuffer без правок.
 * Всё, что ExcelJS нормализует сам (на реальных формах — тысячи записей), есть
 * и в контроле, поэтому в отчёт попадают только НАШИ изменения стилей.
 *
 * @param {Buffer} original
 * @param {Buffer} result
 * @returns {Promise<{ok:boolean, problems:string[], control_changed:number}>}
 */
async function verifyXlsxStylesVsBaseline(original, result) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(original);
  const controlBuf = Buffer.from(await wb.xlsx.writeBuffer());

  const base = await styleSnapshot(controlBuf);
  const got = await styleSnapshot(result);
  const problems = [];

  const namesBase = Object.keys(base).sort();
  const namesGot = Object.keys(got).sort();
  if (JSON.stringify(namesBase) !== JSON.stringify(namesGot)) {
    problems.push('состав листов изменился: ' + namesBase.join(',') + ' → ' + namesGot.join(','));
  }
  let controlChanged = 0;
  const origSnap = await styleSnapshot(original);
  for (const n of namesBase) {
    if (origSnap[n]) {
      controlChanged += Object.keys(base[n].cells).filter(
        (a) => origSnap[n].cells[a] !== base[n].cells[a]
      ).length;
    }
  }
  for (const name of namesBase) {
    const A = base[name];
    const B = got[name];
    if (!A || !B) continue;
    // Снимок обрезан по потолку обхода: сравнивать не с чем — говорим честно,
    // а не «проверено». Иначе РП видит integrity_ok=true там, где часть книги
    // не сверялась вовсе.
    if (A.truncated || B.truncated) {
      problems.push('лист «' + name + '»: слишком большой для полной сверки стилей — '
        + 'целостность проверена только в первых строках');
    }
    if (JSON.stringify(A.merges) !== JSON.stringify(B.merges)) {
      problems.push('лист «' + name + '»: изменились объединения ячеек');
    }
    for (const addr of Object.keys(A.cells)) {
      if (!B.cells[addr]) {
        problems.push('лист «' + name + '»: пропала ячейка ' + addr);
        continue;
      }
      if (A.cells[addr] !== B.cells[addr]) {
        problems.push('лист «' + name + '»!' + addr + ': стиль ячейки изменён нашей записью');
      }
    }
  }
  return { ok: problems.length === 0, problems, control_changed: controlChanged };
}

/**
 * Сверить docx: тот же набор частей, тот же текст абзацев (кроме подставленных
 * значений), прежние таблицы. Ловит порчу ZIP/docxtemplater'ом.
 */
function verifyDocx(before, after) {
  const { PizZip } = loadDocxLibs();
  const a = new PizZip(before);
  const b = new PizZip(after);
  const problems = [];
  const filesA = Object.keys(a.files || {}).filter((n) => !a.files[n].dir).sort();
  const filesB = Object.keys(b.files || {}).filter((n) => !b.files[n].dir).sort();
  if (JSON.stringify(filesA) !== JSON.stringify(filesB)) {
    problems.push('состав частей docx изменился');
  }
  const count = (xml, re) => (String(xml).match(re) || []).length;
  for (const name of filesA) {
    if (!DOCX_TEXT_PARTS.test(name) || !b.files[name]) continue;
    const xa = a.files[name].asText();
    const xb = b.files[name].asText();

    // Циклы (`{#items}`…`{/items}`) ЗАКОННО меняют число абзацев: при
    // `paragraphLoop` docxtemplater вырезает абзацы-маркеры и размножает тело
    // по элементам. Считать это «порчей вёрстки» — ложный FAIL: тогда каждая
    // настоящая форма с табличной частью получает integrity_ok=false и РП
    // перестаёт верить флагу. Поэтому для документов с циклами сверяем не
    // абсолютное число абзацев, а сохранность таблиц и шрифтовых описаний;
    // об изменении структуры говорим отдельной строкой, без вердикта «порча».
    const pairs = count(xa, /\{#\s*[\w.-]+\s*\}/g);
    const closes = count(xa, /\{\/\s*[\w.-]+\s*\}/g);
    const hasLoops = pairs > 0 || closes > 0;
    const pa = count(xa, /<w:p\b/g);
    const pb = count(xb, /<w:p\b/g);
    if (!hasLoops && pa !== pb) {
      problems.push(name + ': изменилось число абзацев');
    }
    // Даже с циклами абзацы не могут исчезнуть сверх числа маркеров: две
    // строки на пару. Больше — значит вырезали содержимое шаблона.
    if (hasLoops && pb < pa - 2 * Math.max(pairs, closes)) {
      problems.push(name + ': пропало больше абзацев, чем занимали маркеры циклов ('
        + pa + ' → ' + pb + ', циклов ' + Math.max(pairs, closes) + ')');
    }
    if (count(xa, /<w:tbl>/g) !== count(xb, /<w:tbl>/g)) {
      problems.push(name + ': изменилось число таблиц');
    }
    // `rPr` считаем по УНИКАЛЬНЫМ записям, а не по количеству вхождений.
    // Цикл размножает тело и сворачивает абзацы-маркеры, поэтому общее число
    // естественно падает — но каждый вид оформления обязан сохраниться.
    // Сравнение количеств давало ложный FAIL «пропали описания шрифта» на
    // письмах и отчётах, где 11 уникальных rPr оставались на месте (проверено
    // на obs-letter-tpl: 31→21 абзац, 11→11 уникальных rPr).
    const setRpr = (x) => new Set(x.match(/<w:rPr>[\s\S]*?<\/w:rPr>/g) || []);
    const rprA = setRpr(xa);
    const rprB = setRpr(xb);
    if (rprA.size > 0) {
      const lost = [];
      for (const v of rprA) if (!rprB.has(v)) lost.push(v);
      // Один потерянный вид оформления — уже риск (жирный/курсив/размер),
      // но если их больше половины, это не сжатие цикла, а развал.
      if (lost.length && lost.length >= Math.ceil(rprA.size / 2)) {
        problems.push(name + ': пропало ' + lost.length + ' из ' + rprA.size
          + ' видов оформления текста');
      }
    }
  }
  return { ok: problems.length === 0, problems };
}

// ═══════════════════════════════════════════════════════════════════════════
// ПУБЛИЧНЫЙ API
// ═══════════════════════════════════════════════════════════════════════════

/** Общая проверка входного файла: размер, формат, сигнатура. */
function inspectInput(buf, ext, name) {
  if (!Buffer.isBuffer(buf) || !buf.length) {
    return { ok: false, error: 'пустой файл — читать нечего' };
  }
  if (buf.length > MAX_BYTES) {
    return { ok: false, error: 'файл больше 20 МБ (' + Math.round(buf.length / 1048576) + ' МБ) — ' + 'это не форма заявки' };
  }
  const kind = kindOf(ext, name);
  if (!kind) {
    return { ok: false, error: 'поддерживаются .docx и .xlsx; получено «' + (ext || name || '?') + '»' };
  }
  if (kind === 'doc' || kind === 'xls') return { ok: false, error: BINARY_REFUSAL, kind };
  if (kind === 'xlsm') return { ok: false, error: MACRO_REFUSAL, kind };
  // OOXML — это ZIP: проверяем сигнатуру PK. Иначе PizZip выдаст невнятную
  // ошибку, и РП не поймёт, что файл повреждён или это вообще PDF.
  if (!(buf[0] === 0x50 && buf[1] === 0x4b)) {
    return { ok: false, error: 'файл не похож на ' + kind + ' (нет ZIP-сигнатуры) — ' + 'возможно, это скан под другим расширением', kind };
  }
  return { ok: true, kind };
}

/** Пустое тело xlsx для единообразия обработки. */
async function openWorkbook(buf) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  return wb;
}

/**
 * Разобрать форму: какие поля есть, что заполнится.
 *
 * @param {Buffer} buf
 * @param {string} ext — расширение или имя файла
 * @param {{tenderId?:number, company?:object, db?:object, data?:object, name?:string}} opts
 * @returns {Promise<object>}
 */
async function analyzeForm(buf, ext, opts) {
  const o = opts || {};
  const insp = inspectInput(buf, ext, o.name);
  if (!insp.ok) {
    return { ok: false, error: insp.error, kind: insp.kind || null, detected: null, fields: [], warnings: [] };
  }

  let data = (o.data && o.data.tender && o.data.company) ? o.data : null;
  if (!data && o.db) {
    const built = await buildData(o.db, { tenderId: o.tenderId, company: o.company, actorId: o.actorId });
    if (built.ok) data = built.data;
    else if (o.requireData) {
      return { ok: false, error: built.error, kind: insp.kind, fields: [], warnings: [] };
    }
  }
  // Разбор структуры НЕ требует данных тендера: вопрос «что за форма и какие
  // в ней поля» решается по самому документу. Раньше без `db` возвращался
  // отказ, и РП не мог посмотреть форму до того, как подобрал тендер — хотя
  // именно так он и выбирает, ту ли форму ему прислали. Пустые `data` дают
  // только `has_value: false`, то есть честное «данных ещё нет».
  if (!data) data = { tender: {}, company: {} };

  let res;
  try {
    if (insp.kind === 'docx') res = analyzeDocx(buf, data);
    else res = analyzeXlsx(await openWorkbook(buf), data);
  } catch (e) {
    return {
      ok: false,
      error: 'форма не разобрана: ' + (e && e.message ? e.message : 'ошибка чтения'),
      kind: insp.kind, fields: [], warnings: []
    };
  }

  const fields = res.fields.map((f) => Object.assign({}, f));
  const auto = fields.filter((f) => f.has_value).length;
  const manual = fields.filter((f) => !f.has_value).length;
  const unmatched = fields.filter((f) => !f.key).map((f) => f.label);

  return {
    ok: true,
    kind: insp.kind,
    detected: res.detected,
    // mixed — в документе были И теги, И подписи: РП должен знать, что
    // заполнялись оба вида мест, а не «только теги».
    mixed: !!res.mixed,
    fields,
    total: fields.length,
    auto_fillable: auto,
    need_manual: manual,
    unmatched,
    warnings: res.warnings
  };
}

/**
 * Заполнить форму.
 *
 * @param {Buffer} buf
 * @param {string} ext
 * @param {{tenderId?:number, company?:object, db?:object, data?:object,
 *          mapping?:object, auto?:boolean, name?:string}} opts
 * @returns {Promise<object>}
 */
async function fillForm(buf, ext, opts) {
  const o = opts || {};
  const insp = inspectInput(buf, ext, o.name);
  if (!insp.ok) {
    return { ok: false, error: insp.error, kind: insp.kind || null, filled: 0, skipped: 0, warnings: [] };
  }

  let data = (o.data && o.data.tender && o.data.company) ? o.data : null;
  if (!data) {
    if (!o.db) {
      return { ok: false, error: 'не переданы данные тендера (db+tenderId или data)', filled: 0, skipped: 0, warnings: [] };
    }
    const built = await buildData(o.db, { tenderId: o.tenderId, company: o.company, actorId: o.actorId });
    if (!built.ok) return { ok: false, error: built.error, filled: 0, skipped: 0, warnings: [] };
    data = built.data;
  }

  const mapping = (o.mapping && typeof o.mapping === 'object') ? o.mapping : null;

  try {
    if (insp.kind === 'docx') {
      const { PizZip } = loadDocxLibs();
      const zip = new PizZip(buf);
      const allXml = docxPartsXml(zip).map((p) => p.xml).join('\n');
      const ph = hasDocxPlaceholders(allXml);

      if (ph) {
        let out;
        try {
          out = fillDocxPlaceholders(buf, data, mapping, { auto: o.auto });
        } catch (e) {
          // Кривой тег (`{customer name}` с пробелом) роняет docxtemplater, а
          // его `e.message` — просто «Multi error». РП нужен сам тег, иначе он
          // ищет проблему во всём документе вслепую.
          return {
            ok: false,
            error: 'плейсхолдеры не отрендерены: ' + describeDocxError(e),
            filled: 0, skipped: 0, warnings: []
          };
        }
        // ── Плейсхолдеры И подписи в ОДНОМ документе ────────────────────
        // Формы бывают смешанные: «Предмет: {customer_name}» и рядом
        // «БИК: ______». Раньше при наличии хотя бы одного тега ветка подписей
        // не выполнялась — поля оставались пустыми БЕЗ предупреждения и даже
        // не показывались в разборе (дефект D10 аудита). Добор идёт по уже
        // отрендеренному буферу, иначе подписи внутри тегов перезаписались бы.
        let current = out.buffer;
        let filledCount = out.total - out.missing.length;
        let skippedCount = out.missing.length;
        const warnings = [];
        const applied = [];

        // Тег, под который нет данных, docxtemplater заменяет прочерком.
        // РП должен видеть список ЯВНО: прочерк иначе выглядит как «данных нет
        // в тендере», и он идёт искать их в карточке зря.
        if (out.missing.length) {
          warnings.push('нет значения для ' + out.missing.length + ' тег(ов): '
            + out.missing.slice(0, 12).join(', ')
            + (out.missing.length > 12 ? ' …' : '') + ' — в документе прочерк');
        }

        const rest = fillDocxLabels(current, data, mapping, { auto: o.auto });
        // Теги — в том же `applied`, что и подписи: РП должен видеть состав
        // подстановки даже когда в документе только `{теги}` (дефект F5).
        if (Array.isArray(out.applied)) applied.push.apply(applied, out.applied);
        if (rest.ok) {
          current = rest.buffer;
          filledCount += rest.filled;
          skippedCount += rest.skipped;
          if (Array.isArray(rest.applied)) applied.push.apply(applied, rest.applied);
          warnings.push.apply(warnings, rest.warnings);
        } else if (!/нет ни плейсхолдеров/.test(String(rest.error || ''))) {
          // Настоящая ошибка разбора подписей (не «их просто нет») — говорим.
          warnings.push('подписи в документе не обработаны: ' + rest.error);
        }

        const check = verifyDocx(buf, current);
        if (!check.ok) {
          warnings.push.apply(warnings, check.problems.map((p) => 'проверка вёрстки: ' + p));
        }
        return {
          ok: true,
          kind: 'docx',
          detected: 'placeholder',
          buffer: current,
          mime: DOCX_MIME,
          filled: filledCount,
          skipped: skippedCount,
          applied,
          warnings,
          integrity_ok: check.ok
        };
      }

      const res = fillDocxLabels(buf, data, mapping, { auto: o.auto });
      if (!res.ok) return Object.assign({ filled: 0, skipped: 0, warnings: [] }, res);
      const check = verifyDocx(buf, res.buffer);
      return {
        ok: true,
        kind: 'docx',
        detected: 'labeled',
        buffer: res.buffer,
        mime: DOCX_MIME,
        filled: res.filled,
        skipped: res.skipped,
        applied: res.applied,
        warnings: res.warnings.concat(check.ok ? [] : check.problems.map((p) => 'проверка вёрстки: ' + p)),
        integrity_ok: check.ok
      };
    }

    // ── XLSX ──────────────────────────────────────────────────────────────
    const wb = await openWorkbook(buf);
    const res = fillXlsx(wb, data, mapping, { auto: o.auto });
    if (!res.ok) {
      return {
        ok: false, error: res.error, kind: 'xlsx',
        filled: 0, skipped: 0, warnings: res.warnings || []
      };
    }
    const out = Buffer.from(await wb.xlsx.writeBuffer());

    // Пустая книга без данных — это ошибка записи, а не «форма заполнена».
    if (!out.length) {
      return { ok: false, error: 'книга записалась пустой — файл не сохранён', filled: 0, skipped: 0, warnings: [] };
    }

    let stylesOk = true;
    const styleProblems = [];
    try {
      const check = await verifyXlsxStylesVsBaseline(buf, out);
      stylesOk = check.ok;
      if (!check.ok) styleProblems.push.apply(styleProblems, check.problems);
    } catch (e) {
      stylesOk = false;
      styleProblems.push('стили не сверены: ' + (e && e.message ? e.message : 'ошибка чтения'));
    }

    return {
      ok: true,
      kind: 'xlsx',
      detected: 'labeled',
      buffer: out,
      mime: XLSX_MIME,
      filled: res.filled,
      skipped: res.skipped,
      applied: res.applied,
      warnings: (res.warnings || []).concat(styleProblems.map((p) => 'проверка стилей: ' + p)),
      integrity_ok: stylesOk
    };
  } catch (e) {
    return {
      ok: false,
      error: 'форма не заполнена: ' + (e && e.message ? e.message : 'ошибка обработки'),
      kind: insp.kind,
      filled: 0, skipped: 0, warnings: []
    };
  }
}

module.exports = {
  MAX_BYTES,
  DOCX_MIME,
  XLSX_MIME,
  analyzeForm,
  fillForm,
  buildData,
  loadCompany,
  loadTenderData,
  normalizeCompany,
  flatAliases,
  arrayAliases,
  normalizeLoopPaths,
  loadTenderPositions,
  verifyXlsxStyles,
  verifyXlsxStylesVsBaseline,
  styleSnapshot,
  verifyDocx,
  inspectInput,
  kindOf,
  // для тестов
  _analyzeDocx: analyzeDocx,
  _analyzeXlsx: analyzeXlsx,
  _fmtDate: fmtDate
};

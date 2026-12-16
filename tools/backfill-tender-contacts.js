'use strict';
/**
 * КОНТАКТЫ ИЗ ДОКУМЕНТОВ ТЕНДЕРОВ (14.11.2026).
 *
 * Требование: «из тендерной документации доставать телефоны, почты, должности,
 * добавочные — и складывать в карточку контрагента, мусор не собирать».
 *
 * Здесь без ИИ: берём текст вложения и вытаскиваем телефоны/почты регулярками,
 * привязывая к ближайшему ФИО/должности по соседним строкам. ИНН клиента
 * известен из заявки — карточка уже существует.
 *
 * Фильтры (по указанию заказчика):
 *  - короче 10 цифр — не берём;
 *  - повтор больше 2 раз по документу — шапка бланка, не контакт;
 *  - 8-800 без добавочного и без ФИО — общая линия, не берём;
 *  - наш собственный номер — не берём.
 *
 * Запуск:
 *   node tools/backfill-tender-contacts.js           # dry-run
 *   node tools/backfill-tender-contacts.js --apply
 *   node tools/backfill-tender-contacts.js --apply --limit=20
 */

const path = require('path');

const MAX_TEXT = 200000;

function arg(name, def = null) {
  const p = process.argv.find((a) => a.startsWith('--' + name));
  if (!p) return def;
  const v = p.split('=')[1];
  return v === undefined ? true : v;
}

/**
 * Наши собственные реквизиты: не должны попадать в карточки клиентов,
 * даже если они есть в тендерной документации (нами же приложенные КП,
 * счета, сметы). ИНН 7736244785 — ООО «Асгард-Сервис».
 */
const OWN_INNS = new Set(['7736244785', '773624478550']);
const OWN_EMAIL_RE = /@(asgard-service\.com|asgard-crm\.ru)$/i;
const OWN_NAME_RE = /асгард/i;

function isOwnContact(c) {
  const digits = String((c && c.phone) || '').replace(/\D/g, '');
  if (digits && (OWN_INNS.has(digits) || OWN_INNS.has(digits.slice(-10)))) return true;
  if (c && c.email && OWN_EMAIL_RE.test(c.email)) return true;
  if (c && c.name && OWN_NAME_RE.test(c.name)) return true;
  if (c && c.position && OWN_NAME_RE.test(c.position)) return true;
  return false;
}

/**
 * Похоже ли совпадение на телефон, а не на реквизит.
 *
 * ИНЦИДЕНТ 14.11.2026: регулярка вытащила ИНН 7736222608, ОГРН 1027739831,
 * расчётный счёт 4070281020 и БИК как «телефоны». Реквизиты — это 10, 13
 * и 20 цифр подряд без разделителей.
 *
 * Правило: телефон либо с префиксом +7/8, либо с разделителями
 * (скобки/дефисы/пробелы), либо заголовок «тел./телефон» рядом.
 */
function isPhoneLike(raw, lineContext) {
  const s = String(raw || '');
  const digits = s.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 11) return false;
  // 11 цифр с префиксом 7/8 — всегда телефон (мобильный/городской с кодом).
  if (digits.length === 11 && /^[78]/.test(digits)) return true;
  if (/^\+(7|8)/.test(s.trim())) return true;
  // Есть разделитель между цифрами — телефон.
  if (/[\s\-()]/.test(s.trim())) return true;
  // 10 цифр подряд без разделителей и без префикса — это ИНН
  // (77…, 50…, 78…), а не телефон. Единственное исключение — рядом
  // написано «тел.», тогда доверяем контексту.
  const ctx = String(lineContext || '');
  if (/(тел|телеф|phone|факс|fax|моб|сотов|контакт)/i.test(ctx)) return true;
  return false;
}

/** Десять последних цифр номера (как в остальной системе). */
function tail10(v) {
  return String(v || '').replace(/\D/g, '').slice(-10);
}

/**
 * Позиции/названия, которые не должны становиться ФИО контакта.
 */
const POSITION_RE = /(директор|генеральн|заместител|начальник|руководител|менеджер|инженер|специалист|бухгалтер|контактн|представител|отдел|департамент|секретарь|закупк|снабжен|коммерческ|техническ|проектн|сметн|главн)/i;

/**
 * Является ли строка похожей на ФИО.
 */
function looksLikeName(line) {
  const s = String(line || '').trim();
  if (s.length < 5 || s.length > 70) return false;
  if (/\d/.test(s)) return false;
  // Реквизиты и наименования организаций — не ФИО.
  // Границы слова обязательны: иначе «Ив-АНО-в» и «Ив-АО-в» ловятся как
  // организационная форма. В JS \b не работает с кириллицей — используем
  // явные lookaround.
  if (/(?<![а-яёa-z])(ООО|ОАО|ЗАО|ПАО|АНО|АО|ИП|наименование|ИНН|КПП|ОГРН|расч[её]тн\w*|банк|сч[её]т|БИК|адрес|почт\w*|телеф\w*|тема|договор|смета|приложение)(?![а-яёa-z])/i.test(s)) return false;
  if (POSITION_RE.test(s) && !/[А-ЯЁ][а-яё]+\s+[А-ЯЁ][а-яё]+/.test(s)) {
    // «Менеджер Иванов И.И.» — годится, «Отдел закупок» — нет.
  }
  // ФИО: 2-3 слова с заглавной буквы, либо Фамилия И.О.
  const words = s.replace(/[«»"'(),]/g, ' ').trim().split(/\s+/);
  if (words.length < 2 || words.length > 4) return false;
  const capital = words.filter((w) => /^[А-ЯЁ]/.test(w)).length;
  if (capital < 2) return false;
  const initials = words.filter((w) => /^[А-ЯЁ]\.?([А-ЯЁ]\.?)?$/.test(w)).length;
  return initials >= 1 || capital >= 2;
}

/**
 * Вытащить контакты из текста документа.
 * Возвращает [{name, position, phone, ext, email, role, confidence}]
 */
function extractContacts(text) {
  const src = String(text || '').slice(0, MAX_TEXT);
  if (!src) return [];
  const lines = src.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  // Считаем повторы номеров: >2 — шапка бланка/общая линия.
  const freq = new Map();
  const phoneRe = /(?:\+7|8)?[\s\-()]*\d{3}[\s\-()]*\d{3}[\s\-()]*\d{2}[\s\-()]*\d{2}/g;
  const rawAll = src.match(phoneRe) || [];
  for (const raw of rawAll) {
    if (!isPhoneLike(raw)) continue;
    const k = tail10(raw);
    if (k.length === 10) freq.set(k, (freq.get(k) || 0) + 1);
  }

  const out = [];
  const seen = new Set();

  const push = (c) => {
    if (isOwnContact(c)) return;
    const key = (c.phone ? tail10(c.phone) : '') + '|' + (c.email || '').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(c);
  };

  // 1) Почты — с привязкой по близости строк.
  const emailRe = /[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/gi;
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(emailRe);
    if (!m) continue;
    const near = [lines[i - 2], lines[i - 1], lines[i], lines[i + 1]].filter(Boolean).join(' ');
    const nameLine = [lines[i - 1], lines[i - 2]].find((l) => l && looksLikeName(l)) || null;
    const posLine = [lines[i + 1], lines[i - 1], lines[i]].find((l) => l && POSITION_RE.test(l) && l.length < 90) || null;
    for (const em of m) {
      push({
        name: nameLine ? nameLine.replace(/[,;]$/, '') : null,
        position: posLine ? posLine.replace(/[,;]$/, '') : null,
        phone: null,
        ext: null,
        email: em.toLowerCase(),
        role: 'contact',
        confidence: 'medium',
        context: near.slice(0, 120),
      });
    }
  }

  // 2) Телефоны — построчно, с окном вокруг.
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const matches = [...line.matchAll(phoneRe)];
    if (!matches.length) continue;

    const window = [lines[i - 2], lines[i - 1], line, lines[i + 1], lines[i + 2]].filter(Boolean).join(' | ');
    // Добавочный: «доб. 123», «вн. 1234», «*123», «(123)».
    const extM = window.match(/(?:доб\.?|вн\.?|внутр\.?|ext\.?)\s*[:№]?\s*(\d{1,5})/i)
      || line.match(/\((\d{2,5})\)/)
      || line.match(/\*\s*(\d{2,5})/);
    const ext = extM ? extM[1] : null;

    const nameLine = [lines[i - 1], lines[i - 2], lines[i + 1]].find((l) => l && looksLikeName(l)) || null;
    const posLine = [lines[i - 1], lines[i], lines[i + 1], lines[i + 2]]
      .find((l) => l && POSITION_RE.test(l) && l.length < 90) || null;

    const emailM = window.match(emailRe);

    for (const mm of matches) {
      const raw = mm[0];
      // КРИТИЧНО: совпадение не должно быть куском более длинного числа.
      // «40702810500000002119» (20-значный счёт) иначе даёт «телефон»
      // 4070281050 просто потому, что внутри 20 цифр есть 10.
      const before = line[mm.index - 1];
      const after = line[mm.index + raw.length];
      if (before && /\d/.test(before)) continue;
      if (after && /\d/.test(after)) continue;

      // Контекст для «похоже на телефон» — ТОЛЬКО текущая строка.
      // Широкое окно подхватывало «Телефон:» из соседней строки и пропускало
      // расчётный счёт как номер.
      if (!isPhoneLike(raw, line)) continue;
      const digits = raw.replace(/\D/g, '');
      if (digits.length < 10) continue;
      const t = tail10(digits);
      if (t.length !== 10) continue;
      // Шапка бланка: один и тот же номер больше 2 раз.
      if ((freq.get(t) || 0) > 2) continue;
      // 8-800 без добавочного и без ФИО — общая линия.
      // Проверяем по ИСХОДНЫМ цифрам: tail10 уже срезал «8».
      const is800 = /^8800/.test(digits) || /^800/.test(digits);
      if (is800 && !ext && !nameLine) continue;

      let role = 'contact';
      if (/факс|fax/i.test(window)) role = 'fax';
      else if (/8\s*800|горяч|hotline/i.test(window) && !ext) role = 'hotline';

      push({
        name: nameLine ? nameLine.replace(/[,;]$/, '') : null,
        position: posLine ? posLine.replace(/[,;]$/, '') : null,
        phone: t,
        ext,
        email: emailM ? emailM[0].toLowerCase() : null,
        role,
        confidence: (nameLine || posLine) ? 'high' : 'low',
        context: window.slice(0, 140),
      });
    }
  }

  return out;
}

/** Документы заявки: вложения письма + вручную загруженные. */
async function documentsForPreTender(row) {
  const db = require('../src/services/db');
  const docs = [];
  for (const d of Array.isArray(row.manual_documents) ? row.manual_documents : []) {
    const p = d.path || d.file_path;
    if (p) docs.push({ path: p, mime: d.mime_type || '', name: d.original_name || d.filename || p });
  }
  if (row.email_id) {
    const r = await db.query(
      `SELECT file_path, mime_type, original_filename
         FROM email_attachments
        WHERE email_id = $1 AND file_path IS NOT NULL
        ORDER BY id`,
      [row.email_id]
    );
    for (const a of r.rows) {
      docs.push({ path: a.file_path, mime: a.mime_type || '', name: a.original_filename || a.file_path });
    }
  }
  return docs;
}

async function main() {
  const db = require('../src/services/db');
  const preTender = require('../src/services/pre-tender-service');
  const { isOwnNumber } = require('../src/services/call-client-link');
  const apply = arg('apply') === true;
  const limit = parseInt(arg('limit', '100'), 10) || 100;

  const r = await db.query(
    `SELECT p.id, p.customer_inn, p.customer_name, p.email_id, p.manual_documents,
            c.name AS card_name, c.contacts
       FROM pre_tender_requests p
       LEFT JOIN customers c ON c.inn = p.customer_inn
      WHERE p.customer_inn ~ '^[0-9]{10,12}$'
      ORDER BY p.id DESC
      LIMIT $1`,
    [limit]
  );

  console.log(`Режим: ${apply ? 'APPLY' : 'DRY-RUN'}. Заявок: ${r.rows.length}\n`);

  let totalAdded = 0;
  let ptWithContacts = 0;
  const applied = [];

  for (const row of r.rows) {
    if (!row.card_name) {
      console.log(`#${row.id} ИНН ${row.customer_inn}: карточки нет — пропуск`);
      continue;
    }
    const docs = await documentsForPreTender(row);
    if (!docs.length) continue;

    const found = [];
    for (const d of docs) {
      let text = null;
      try {
        text = await preTender.__extractTextForDebug(d.path, d.mime);
      } catch (e) {
        // битый/неподдерживаемый файл — не повод падать
      }
      if (!text) continue;
      const list = extractContacts(text);
      for (const c of list) found.push({ ...c, doc: d.name });
    }
    if (!found.length) continue;

    // Отбрасываем наши собственные номера.
    const clean = [];
    for (const c of found) {
      if (c.phone && await isOwnNumber(db, c.phone)) continue;
      clean.push(c);
    }
    if (!clean.length) continue;

    ptWithContacts += 1;
    console.log(`#${row.id} ${row.card_name} [${row.customer_inn}]: ${clean.length} контактов из ${docs.length} файлов`);
    for (const c of clean.slice(0, 8)) {
      console.log(`   ${c.role || 'contact'}: ${c.phone || c.email || '?'}${c.ext ? ' доб.' + c.ext : ''}${c.name ? ' · ' + c.name : ''}${c.position ? ' (' + c.position + ')' : ''}`);
    }
    if (clean.length > 8) console.log(`   ... ещё ${clean.length - 8}`);

    if (!apply) continue;

    // Сливаем в contacts карточки.
    const contacts = Array.isArray(row.contacts) ? row.contacts.slice() : [];
    let added = 0;
    for (const c of clean) {
      const p10 = c.phone ? tail10(c.phone) : null;
      const mail = (c.email || '').toLowerCase();
      const exists = contacts.some((x) => {
        if (p10 && (tail10(x && x.phone) === p10 || tail10(x && x.phone2) === p10)) return true;
        if (mail && String(x && x.email || '').toLowerCase() === mail) return true;
        return false;
      });
      if (exists) continue;
      contacts.push({
        name: c.name || null,
        position: c.position || null,
        phone: c.phone || null,
        phone2: null,
        ext: c.ext || null,
        email: c.email || null,
        role: c.role || 'contact',
        source: 'tender_doc',
        is_primary: false,
      });
      added += 1;
    }
    if (!added) continue;

    if (!contacts.some((x) => x.is_primary)) {
      const idx = contacts.findIndex((x) => (x.role || 'contact') === 'contact' && (x.phone || x.email));
      if (idx >= 0) contacts[idx].is_primary = true;
    }

    await db.query('UPDATE customers SET contacts = $2::jsonb, updated_at = NOW() WHERE inn = $1',
      [row.customer_inn, JSON.stringify(contacts)]);
    totalAdded += added;
    applied.push({ pt: row.id, inn: row.customer_inn, added });
    console.log(`   → +${added} в карточку`);
  }

  console.log('\n=== ИТОГ ===');
  console.log(`Заявок с найденными контактами: ${ptWithContacts}`);
  if (apply) {
    console.log(`Добавлено контактов: ${totalAdded} (в ${applied.length} карточек)`);
  } else {
    console.log('DRY-RUN: в БД ничего не записано. Запусти с --apply.');
  }

  await db.pool.end();
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}

module.exports = { extractContacts, looksLikeName, isPhoneLike };

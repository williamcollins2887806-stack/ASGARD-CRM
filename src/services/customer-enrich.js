'use strict';

/**
 * Дополнение карточки контрагента из письма/документа (23.11.2026).
 *
 * ЗАДАЧА. Клиент позвонил — создалась карточка с телефоном и ИНН из
 * определителя. Потом он прислал ТЗ на почту, где другие телефон, почта,
 * название и ИНН. Всё это должно ДОПИСАТЬСЯ в ту же карточку, а не
 * потеряться.
 *
 * ЧТО БЫЛО НЕ ТАК. Существовал syncContactsToCustomer, но он:
 *   1. искал карточку ТОЛЬКО по ИНН — если ИНН в письме не распознан
 *      или в карточке пуст, связь не находилась;
 *   2. дописывал только телефон в contacts[] — название, почта, КПП,
 *      ОГРН, адрес терялись;
 *   3. извлекал реквизиты только из ответа ИИ, хотя КПП/ОГРН часто
 *      стоят в подписи письма обычным текстом;
 *   4. не умел найти карточку по домену почты (i.gavrilova@
 *      stroytransgaz.com → карточка «Стройтрансгаз»).
 *
 * ПРИНЦИПЫ.
 *   - Fill-only: пустое заполняем, заполненное НЕ перетираем. Реквизиты
 *     мог уточнить человек вручную; затирать их автоматикой нельзя.
 *   - Контакты в contacts[] добавляются, но не заменяют существующие:
 *     у одного юрлица их несколько, и все нужны.
 *   - Карточку НЕ создаём. Если её нет — не дело письма её заводить;
 *     заявка живёт и без карточки, а мусорная карточка хуже отсутствия.
 *     (Найти её потом по телефону дешевле, чем разбирать дубли.)
 */

const { extractSignatureData, extractRequisites } = require('./pre-tender-service');

const normPhone = (v) => {
  const d = String(v || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : null;
};

const empty = (v) => v === null || v === undefined || String(v).trim() === '';

/**
 * buildPatch — вычисляет, что именно можно дописать.
 * Отдельная функция без БД: её удобно проверять тестом.
 * @returns {{cols: Object, contacts: Array}}
 */
function buildPatch(current, incoming) {
  const cols = {};

  const fill = (col, val) => {
    if (empty(current && current[col]) && !empty(val)) {
      cols[col] = String(val).trim().slice(0, 500);
    }
  };

  // name и full_name.
  //
  // Сложность: в карточке из звонка `name` часто выглядит как «АО "СТГ",
  // АО "Стройтрансгаз"» — определитель вернул список алиасов. Это НЕ
  // короткое имя, и сравнивать длины бессмысленно.
  //
  // Правило:
  //   - пусто → заполняем;
  //   - в карточке мусор «Без названия» → заменяем;
  //   - в карточке список алиасов (есть кавычки/запятая) → пишем чистое
  //     название в full_name, name не трогаем;
  //   - иначе не трогаем вовсе (человек мог уточнить вручную).
  const looksLikeAliasList = (v) => {
    const s = String(v || '');
    return (/["']/.test(s) && /,/.test(s)) || /без названия|неизвестн/i.test(s);
  };

  if (!empty(incoming.name)) {
    if (empty(current && current.name) || /^без названия|неизвестн/i.test(String(current.name))) {
      cols.name = String(incoming.name).trim().slice(0, 255);
    } else if (looksLikeAliasList(current.name) && empty(current.full_name)) {
      cols.full_name = String(incoming.name).trim().slice(0, 500);
    }
  }

  fill('inn', incoming.inn);
  fill('kpp', incoming.kpp);
  fill('ogrn', incoming.ogrn);
  fill('email', incoming.email);
  fill('address', incoming.address);
  fill('city', incoming.city);

  // Телефон компании: дописываем, только если в карточке пусто.
  // Если в карточке личный мобильный звонящего, а в письме общий номер
  // компании — это не замена, а ДОПОЛНЕНИЕ, поэтому идёт в contacts[].
  fill('phone', incoming.phone);

  // ── Контакты ────────────────────────────────────────────────────────
  const currentContacts = Array.isArray(current && current.contacts)
    ? current.contacts.slice()
    : [];

  const seen = new Set();
  for (const c of currentContacts) {
    const p = normPhone(c && c.phone);
    if (p) seen.add(p);
    const p2 = normPhone(c && c.phone2);
    if (p2) seen.add(p2);
  }

  const added = [];
  for (const c of (incoming.contacts || [])) {
    const p = normPhone(c && c.phone);
    if (!p) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    added.push({
      name: (c && c.name) || null,
      position: (c && c.position) || null,
      phone: String(c.phone).replace(/\D/g, ''),
      phone2: normPhone(c && c.phone2) ? String(c.phone2).replace(/\D/g, '') : null,
      ext: (c && c.ext) || null,
      email: (c && c.email) || null,
      role: ['contact', 'fax', 'hotline', 'unknown'].includes(String(c && c.role || '').toLowerCase())
        ? String(c.role).toLowerCase() : 'contact',
      source: 'email',
      is_primary: false
    });
  }

  if (added.length) {
    // Почта и ФИО, упомянутые в письме, тоже становятся контактом —
    // иначе их негде увидеть в карточке.
    const hasPerson = added.some((c) => c.name);
    if (!hasPerson && !empty(incoming.contactPerson) && !empty(incoming.phone)) {
      const p = normPhone(incoming.phone);
      if (p && !seen.has(p)) {
        added.push({
          name: String(incoming.contactPerson).trim(),
          position: null,
          phone: String(incoming.phone).replace(/\D/g, ''),
          phone2: null,
          ext: null,
          email: empty(incoming.email) ? null : String(incoming.email).trim(),
          role: 'contact',
          source: 'email',
          is_primary: false
        });
        seen.add(p);
      }
    }
    // Первый контакт становится основным, если основного ещё нет.
    if (!currentContacts.some((x) => x && x.is_primary) && added.length) {
      added[0].is_primary = true;
    }
  }

  return { cols, contacts: currentContacts.concat(added), addedCount: added.length };
}

/**
 * Находит карточку контрагента по доступным ключам.
 *
 * Порядок важен: ИНН уникален, дальше телефон, дальше домен почты.
 * Домен — последний резерв: он может принадлежать и нашему клиенту, и
 * перевозчику, поэтому используется только когда ИНН и телефон пусты.
 */
async function findCustomerCard(db, { inn, phone, email, name }) {
  const innClean = String(inn || '').replace(/\D/g, '');
  const p10 = normPhone(phone);

  // Наша собственная карточка не должна находиться НИКОГДА: письма
  // приходят с подписью наших сотрудников, и их телефон есть в карточке
  // «Асгард-Сервис». Живой тест 23.11.2026: письмо «НАО СВЕЗА-Мантурово»
  // пришло от n.androsov@asgard-service.com, функция нашла карточку #6151
  // (мы сами) и пыталась дописать реквизиты клиента в неё.
  const ownInn = String(process.env.ASGARD_OWN_INN || '7736244785').replace(/\D/g, '');
  const notOurs = `((regexp_replace(COALESCE(c.inn,''), '\\D', '', 'g') <> '${ownInn}')
                    AND c.name NOT ILIKE '%асгард%')`;

  if (innClean.length === 10 || innClean.length === 12) {
    // По ИНН ищем и нашу карточку тоже — если ИНН совпал, это факт.
    const r = await db.query(
      `SELECT * FROM customers
        WHERE regexp_replace(COALESCE(inn, ''), '\\D', '', 'g') = $1 LIMIT 1`,
      [innClean]
    );
    if (r.rows[0]) return r.rows[0];
  }

  if (p10) {
    const r = await db.query(
      `SELECT c.* FROM customers c
        WHERE ((right(regexp_replace(COALESCE(c.phone, ''), '\\D', '', 'g'), 10) = $1)
           OR EXISTS (
             SELECT 1 FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(COALESCE(c.contacts, '[]'::jsonb)) = 'array'
                    THEN COALESCE(c.contacts, '[]'::jsonb) ELSE '[]'::jsonb END
             ) AS e
             WHERE right(regexp_replace(COALESCE(e->>'phone', ''), '\\D', '', 'g'), 10) = $1
           ))
           AND ${notOurs}
        ORDER BY c.created_at ASC
        LIMIT 1`,
      [p10]
    );
    if (r.rows[0]) return r.rows[0];
  }

  const mail = String(email || '').trim().toLowerCase();
  // ВАЖНО (23.11.2026): домен берём только из настоящего адреса.
  // Баг: в from_email иногда попадает «mailto:...@asgard-service.com» из
  // HTML-письма, и поиск по домену находил НАШУ ЖЕ карточку #6151 для
  // любого клиента — реквизиты всех писем уезжали в «Асгард-Сервис».
  const addr = (mail.match(/[\w.+-]+@([\w-]+\.[\w.-]+)/) || [])[1];
  const ownDomain = String(process.env.ASGARD_OWN_DOMAIN || 'asgard-service.com').toLowerCase();
  // D-448 (FAIL верификатора, раунд 3): здесь был СВОЙ, неполный список
  // бесплатных доменов — без icloud/outlook/hotmail/ya.ru/me.com. На проде
  // на @icloud.com две разные организации, и письмо с icloud подставляло
  // САМУЮ СТАРУЮ чужую карточку. Теперь общий список проекта.
  const { isPublicMailDomain } = require('../lib/own-contacts');
  const isFree = isPublicMailDomain(addr || '');

  if (addr && !isFree && addr !== ownDomain) {
    const r = await db.query(
      `SELECT * FROM customers
        WHERE LOWER(COALESCE(email, '')) = $1
           OR LOWER(COALESCE(email, '')) LIKE '%@' || $2
        ORDER BY created_at ASC
        LIMIT 1`,
      [mail, addr]
    );
    if (r.rows[0]) return r.rows[0];
  }

  // Последний резерв — название, сравнение по значимым словам (V513).
  // Защита: никогда не возвращаем НАШУ карточку — иначе реквизиты клиента
  // уедут в «Асгард-Сервис» (этот баг поймал живой тест 23.11.2026).
  if (!empty(name)) {
    const ownInn = String(process.env.ASGARD_OWN_INN || '').replace(/\D/g, '');
    const r = await db.query(
      `SELECT c.* FROM customers c
        WHERE company_names_match(c.name, $1)
          AND ($2 = '' OR regexp_replace(COALESCE(c.inn, ''), '\\D', '', 'g') <> $2)
          AND c.name NOT ILIKE '%асгард%'
        ORDER BY c.created_at ASC
        LIMIT 1`,
      [String(name), ownInn]
    );
    if (r.rows[0]) return r.rows[0];
  }
  return null;
}

/**
 * Главная точка входа: дописать карточку контрагента из письма.
 *
 * @param {object} db
 * @param {object} src — { text, inn, kpp, ogrn, name, email, phone, contactPerson }
 * @returns {Promise<{updated:boolean, customerId?:number, filled?:string[], contacts?:number, reason?:string}>}
 */
async function enrichCustomerFromEmail(db, src) {
  const s = src || {};

  // Реквизиты из текста письма — в дополнение к тому, что дал ИИ.
  const fromText = extractRequisites ? extractRequisites(s.text || '') : {};
  const sig = extractSignatureData ? extractSignatureData(s.text || '') : {};

  // Наша собственная почта в карточку клиента попасть не должна.
  // Живой дефект 23.11.2026: при пересылке письма from_email — наш адрес
  // (pd@asgard-service.com), и он записался в карточку «БАРИЛЛА РУС».
  const ownDomain = String(process.env.ASGARD_OWN_DOMAIN || 'asgard-service.com').toLowerCase();
  const incomingEmail = (() => {
    const e = String(s.email || '').trim();
    if (!e) return null;
    const dom = (e.match(/@([\w-]+\.[\w.-]+)/) || [])[1];
    if (dom && dom.toLowerCase() === ownDomain) return null;
    return e;
  })();

  const inn = s.inn || fromText.inn || null;
  const kpp = s.kpp || fromText.kpp || null;
  const ogrn = s.ogrn || fromText.ogrn || null;
  const phone = s.phone || sig.phone || fromText.phone || null;
  const name = s.name || sig.company || null;

  const card = await findCustomerCard(db, { inn, phone, email: incomingEmail, name });
  if (!card) {
    // Карточки нет. Создаём, только если есть валидный ИНН и осмысленное
    // название, — иначе получится мусорная строка в справочнике.
    const mk = await createCustomerCardIfMissing(db, {
      inn, kpp, ogrn, name, email: incomingEmail, phone,
      city: fromText.city || s.city, address: fromText.address || s.address
    });
    if (!mk.created) {
      return { updated: false, reason: mk.reason || 'customer_not_found' };
    }
    return {
      updated: true,
      customerId: mk.id,
      created: true,
      filled: mk.filled || ['inn', 'name'],
      contacts: 0
    };
  }
  const patch = buildPatch(card, {
    inn, kpp, ogrn,
    name,
    email: incomingEmail,
    phone,
    address: fromText.address || null,
    city: fromText.city || null,
    contactPerson: s.contactPerson || null,
    contacts: fromText.contacts || []
  });

  const cols = Object.keys(patch.cols);
  const hasContacts = patch.addedCount > 0;

  if (!cols.length && !hasContacts) {
    return { updated: false, customerId: card.id, reason: 'nothing_new' };
  }

  const sets = cols.map((c, i) => `${c} = $${i + 1}`);
  const vals = cols.map((c) => patch.cols[c]);

  if (hasContacts) {
    vals.push(JSON.stringify(patch.contacts));
    sets.push(`contacts = $${vals.length}::jsonb`);
  }

  vals.push(card.id);
  await db.query(
    `UPDATE customers SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${vals.length}`,
    vals
  );

  console.log(
    `[customer-enrich] карточка #${card.id} «${card.name}»: дописано ${cols.length} полей` +
    (cols.length ? ` (${cols.join(', ')})` : '') +
    (hasContacts ? `, +${patch.addedCount} контактов` : '')
  );

  return {
    updated: true,
    customerId: card.id,
    filled: cols,
    contacts: patch.addedCount
  };
}

/**
 * Создаёт карточку контрагента, если её нет и есть чем её опознать.
 *
 * ПОЧЕМУ ЭТО НУЖНО. В базе 32 заявки с телефоном и НИ ОДНОЙ карточки
 * клиента: создать её было некому. Дальше эти заявки не находятся ни по
 * телефону, ни по ИНН — отсюда и дубли, и потерянные клиенты.
 *
 * УСЛОВИЯ (все обязательны):
 *   - валидный ИНН по контрольной сумме (иначе карточка будет мусорной);
 *   - непустое осмысленное название;
 *   - ИНН не наш собственный.
 *
 * Если ИНН нет — карточку НЕ создаём. Мусорная карточка хуже отсутствия:
 * по ней потом не отличить реального клиента от случайной строки.
 *
 * @returns {Promise<{created:boolean, id?:number, reason?:string}>}
 */
async function createCustomerCardIfMissing(db, src) {
  const { validCounterpartyInn, isStubOrgName, digitsInn } = require('./counterparty-inn');
  const ownInn = String(process.env.ASGARD_OWN_INN || '').replace(/\D/g, '');

  const inn = digitsInn(src && src.inn);
  if (!validCounterpartyInn(inn)) {
    return { created: false, reason: 'bad_inn' };
  }
  if (ownInn && inn === ownInn) {
    return { created: false, reason: 'own_inn' };
  }

  const name = String((src && src.name) || '').trim();
  if (isStubOrgName(name)) {
    return { created: false, reason: 'no_name' };
  }

  const exists = await db.query(
    `SELECT id FROM customers
      WHERE regexp_replace(COALESCE(inn, ''), '\\D', '', 'g') = $1 LIMIT 1`,
    [inn]
  );
  if (exists.rows[0]) {
    return { created: false, id: exists.rows[0].id, reason: 'already_exists' };
  }

  const cols = ['inn', 'name', 'phone', 'email', 'city', 'address', 'kpp', 'ogrn'];
  const vals = [
    inn,
    name.slice(0, 255),
    src.phone || null,
    src.email || null,
    src.city || null,
    src.address || null,
    src.kpp || null,
    src.ogrn || null
  ];

  // contacts обязателен (NOT NULL) — кладём пустой массив.
  const r = await db.query(
    `INSERT INTO customers (${cols.join(',')}, contacts, created_at, updated_at)
     VALUES (${cols.map((_, i) => '$' + (i + 1)).join(',')}, '[]'::jsonb, NOW(), NOW())
     RETURNING id`,
    vals
  );

  // Отчитываемся только реально заполненными полями: раньше в ответе
  // перечислялись все колонки INSERT, включая пустые (email при пустой
  // почте), и сообщение врало о том, что записано.
  const filled = cols.filter((c, i) => vals[i] !== null && String(vals[i]).trim() !== '');

  console.log(`[customer-enrich] создана карточка #${r.rows[0].id} «${name}» (ИНН ${inn})`);
  return { created: true, id: r.rows[0].id, filled };
}

module.exports = {
  enrichCustomerFromEmail,
  findCustomerCard,
  buildPatch,
  createCustomerCardIfMissing
};

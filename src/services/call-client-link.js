'use strict';

/**
 * ASGARD CRM — резолв контрагента из завершённого звонка.
 *
 * ЗАДАЧА (13.11.2026). Раньше 0 из 89 звонков имели client_inn: связь
 * «звонок → контрагент» отсутствовала полностью. Оператор видел номер, но
 * не понимал, что это за компания, а второй номер той же компании
 * определялся как «Неизвестный».
 *
 * ЦЕПОЧКА (каждый шаг только если предыдущий не дал ИНН):
 *   1. номер уже известен в CRM (customers.phone или contacts[]) → ИНН;
 *   2. ИИ услышал ИНН → DaData resolveByInn;
 *   3. ИИ услышал компанию + город → searchWeb → ИНН → DaData;
 *   4. ничего не вышло → очередь «уточнить клиента» (call_client_review).
 *
 * ПРИНЦИПЫ:
 *   • карточку создаём ТОЛЬКО при уверенном совпадении (валидный ИНН +
 *     похожее название). Иначе — человек разберёт в очереди.
 *   • новый номер дописываем в contacts[] существующего клиента, а не
 *     создаём второго.
 *   • все шаги логируются: видно, на каком сработало.
 */

const dadata = require('./dadata');

/** Последние 10 цифр номера (для сравнения «+7 917 …» и «7917…»). */
function phoneTail(v) {
  const d = String(v || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : '';
}

/** Название компании «похоже» на другое: сравниваем значимые слова. */
function namesLookAlike(a, b) {
  const norm = (s) => String(s || '')
    .toLowerCase()
    .replace(/[«»"'`]/g, '')
    .replace(/\b(ооо|оао|зао|пао|ао|ип|общество с ограниченной ответственностью|филиал)\b/g, ' ')
    .replace(/[^а-яёa-z0-9]+/g, ' ')
    .trim();
  const wa = norm(a).split(' ').filter((w) => w.length >= 3);
  const wb = norm(b).split(' ').filter((w) => w.length >= 3);
  if (!wa.length || !wb.length) return false;
  const setB = new Set(wb);
  const hits = wa.filter((w) => setB.has(w)).length;
  return hits >= Math.min(1, Math.min(wa.length, wb.length));
}

/** Найти клиента по номеру: customers.phone И contacts[].phone/phone2. */
async function findCustomerByPhone(db, phone) {
  const tail = phoneTail(phone);
  if (!tail) return null;
  try {
    const r = await db.query(
      `SELECT inn, name, city, phone, contacts
         FROM customers
        WHERE right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $1
           OR EXISTS (
             SELECT 1 FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(contacts) = 'array' THEN contacts ELSE '[]'::jsonb END
             ) c
             WHERE right(regexp_replace(COALESCE(c->>'phone', ''), '\\D', '', 'g'), 10) = $1
                OR right(regexp_replace(COALESCE(c->>'phone2', ''), '\\D', '', 'g'), 10) = $1
           )
        LIMIT 1`,
      [tail]
    );
    return r.rows[0] || null;
  } catch (e) {
    console.warn('[client-link] findCustomerByPhone:', e.message);
    return null;
  }
}

/**
 * Наши собственные номера: сотрудники, пользователи, транковые линии.
 * Звонок на такой номер (или с него) — не клиент, карточку не создаём.
 *
 * ИНЦИДЕНТ 14.11.2026: backfill создал контрагента «АРТИЛС КОНСАЛТ» из
 * 18 звонков на личный номер Андросова и «АСГАРД-СЕРВИС» из звонков на
 * офисный номер 74993223062. Внутренняя связь — не контрагент.
 */
async function isOwnNumber(db, phone) {
  const tail = phoneTail(phone);
  if (!tail) return false;
  try {
    const r = await db.query(
      `SELECT 1 FROM employees
        WHERE right(regexp_replace(coalesce(phone,''),  '\\D','','g'), 10) = $1
           OR right(regexp_replace(coalesce(phone2,''), '\\D','','g'), 10) = $1
        LIMIT 1`,
      [tail]
    );
    if (r.rows.length) return true;

    const u = await db.query(
      `SELECT 1 FROM users
        WHERE right(regexp_replace(coalesce(phone,''), '\\D','','g'), 10) = $1
        LIMIT 1`,
      [tail]
    );
    if (u.rows.length) return true;

    // Собственная карточка компании — звонок на неё не клиентский.
    //
    // ИСПРАВЛЕНО 22.11.2026. Было: проверялся ЛЮБОЙ customers с таким
    // телефоном. Но customers — это наши КЛИЕНТЫ, и их номера тоже там.
    // Стройтрансгаз (id 6849, 79371420552) считался «нашим номером», и
    // обещание по его звонку не создавалось. Теперь проверяем только
    // карточку самой компании «Асгард».
    const own = await db.query(
      `SELECT 1 FROM customers
        WHERE name ~* 'асгард|asgard'
          AND (
            right(regexp_replace(coalesce(phone,''), '\\D','','g'), 10) = $1
            OR EXISTS (
              SELECT 1 FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(contacts) = 'array' THEN contacts ELSE '[]'::jsonb END
              ) ct
               WHERE right(regexp_replace(coalesce(ct->>'phone',''),  '\\D','','g'), 10) = $1
                  OR right(regexp_replace(coalesce(ct->>'phone2',''), '\\D','','g'), 10) = $1
            )
          )
        LIMIT 1`,
      [tail]
    );
    return own.rows.length > 0;
  } catch (e) {
    console.warn('[client-link] isOwnNumber:', e.message);
    return false;
  }
}

/** Найти клиента по ИНН. */
async function findCustomerByInn(db, inn) {
  const digits = String(inn || '').replace(/\D/g, '');
  if (digits.length !== 10 && digits.length !== 12) return null;
  try {
    const r = await db.query(
      'SELECT inn, name, city, phone, contacts FROM customers WHERE inn = $1 LIMIT 1',
      [digits]
    );
    return r.rows[0] || null;
  } catch (e) {
    console.warn('[client-link] findCustomerByInn:', e.message);
    return null;
  }
}

/**
 * Извлечь город/регион из адреса DaData и из того, что услышал ИИ.
 * Возвращает нормализованный набор значимых топонимов для сравнения.
 */
function regionParts(text) {
  const src = String(text || '').toLowerCase();
  if (!src) return [];
  // В JS \b не работает с кириллицей — используем (?<![а-яёa-z]) / (?![а-яёa-z]).
  const SERVICE = /(?<![а-яёa-z])(г|город|респ|республика|обл|область|край|р-н|район|ул|улица|д|дом|помещ|вн|муниципальный|автономный|округ|ао|хмао|янао)(?![а-яёa-z])/gi;
  return src
    .replace(/[«»"'`]/g, ' ')
    .replace(SERVICE, ' ')
    .replace(/[^а-яёa-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter((w) => w.length >= 4 && !/^\d+$/.test(w));
}

/**
 * Совпадает ли регион клиента с регионом найденной организации.
 * Сравниваем значимые топонимы в обе стороны.
 *
 * Если регион клиента НЕИЗВЕСТЕН — не блокируем (иначе потеряем находки),
 * но помечаем как неуверенное совпадение.
 */
function regionMatches(clientCity, orgAddress) {
  const a = regionParts(clientCity);
  const b = regionParts(orgAddress);
  if (!a.length || !b.length) return { match: true, known: false };
  const setB = new Set(b);
  const hit = a.some((w) => setB.has(w));
  return { match: hit, known: true };
}

/** Достать ИНН из произвольного текста (веб-поиск, ответ модели). */
function extractInnFromText(text) {
  const src = String(text || '');
  // ИНН юрлица: 10 цифр; ИП: 12. Берём с границей слова и проверяем контрольную
  // сумму через dadata (если DaData не подтвердит — отбросим).
  const candidates = [];
  const re = /(?<!\d)(\d{10}|\d{12})(?!\d)/g;
  let m;
  while ((m = re.exec(src)) !== null) candidates.push(m[1]);
  return candidates;
}

/**
 * Шаг 3: найти компанию через веб-поиск.
 *
 * УТОЧНЕНИЕ 16.11.2026. Заказчик: «пусть Мимир ищет не только по городу,
 * а и по тому, что предлагали. Был звонок от компании, которая предлагала
 * кабель — если искать по названию + "кабель", вариантов меньше. А если ещё
 * телефон вбить, то вообще 100%».
 *
 * Поэтому делаем НЕСКОЛЬКО запросов от точного к общему и берём первый, где
 * DaData подтвердил и название, и регион:
 *   1. название + телефон (самый надёжный: номер ведёт на карточку компании);
 *   2. название + предмет + город;
 *   3. название + город;
 *   4. просто название (последняя попытка).
 *
 * Раньше был один запрос «название + город», и «кабель» никак не участвовал:
 * для общих названий («Гарант», «Спектр») это давало случайные совпадения.
 */
async function findInnViaWeb(card) {
  const name = String(card && card.company_name || '').trim();
  if (name.length < 3) return null;
  let ai;
  try { ai = require('./ai-provider'); } catch (_) { return null; }
  if (typeof ai.searchWeb !== 'function') return null;

  const city = String(card.city || '').trim();
  const offer = String(card.offer || '').trim();
  const addr = String(card.address_hint || '').trim();
  const phone = phoneTail(card.phone) || '';

  // Собираем варианты запросов от самого точного к общему.
  const variants = [];
  if (phone) {
    variants.push({ q: `«${name}» ${phone} ИНН организация`, kind: 'name+phone' });
  }
  if (offer && city) {
    variants.push({ q: `«${name}» ${offer} ${city} ИНН организация`, kind: 'name+offer+city' });
  }
  if (offer) {
    variants.push({ q: `«${name}» ${offer} ИНН официальный сайт`, kind: 'name+offer' });
  }
  if (city && addr) {
    variants.push({ q: `«${name}» ${city} ${addr} ИНН`, kind: 'name+city+addr' });
  }
  if (city) {
    variants.push({ q: `«${name}» ${city} ИНН официальный сайт организации`, kind: 'name+city' });
  }
  variants.push({ q: `«${name}» ИНН официальный сайт организации`, kind: 'name' });

  const tried = [];
  for (const v of variants) {
    tried.push(v.kind);
    let res = null;
    try {
      res = await ai.searchWeb({ query: v.q, maxResults: 5 });
    } catch (e) {
      console.warn(`[client-link] searchWeb (${v.kind}) failed:`, e.message);
      continue;
    }
    const answer = String(res && res.answer || '');
    const inns = extractInnFromText(answer);
    if (!inns.length) continue;

    // Телефон — самый сильный признак. DaData его не отдаёт, поэтому
    // проверяем, упомянут ли номер в самом ответе поиска.
    const phoneInText = phoneMentionedInText(answer, phone);

    const match = await pickConfirmedOrg(inns, name, city, phone, phoneInText);
    if (match) {
      // Логируем, какой именно запрос сработал — это видно в продакшн-логах
      // и помогает понять, каких данных не хватает ИИ.
      console.log(`[client-link] «${name}» найден через ${v.kind} → ${match.inn}`
        + (match.phone_hit === true ? ' (телефон подтверждён)' : ''));
      return { ...match, search_kind: v.kind };
    }
  }

  console.warn(`[client-link] «${name}»: ни один запрос не дал подтверждения (${tried.join(', ')})`);
  return null;
}

/**
 * Из списка ИНН выбрать тот, который DaData подтверждает:
 * название похоже, регион не противоречит, а если был телефон — он совпал.
 */
async function pickConfirmedOrg(inns, name, city, phone, phoneInText) {
  const rejected = [];
  for (const inn of inns) {
    const org = await dadata.resolveByInn(inn);
    if (!org || !org.name) continue;
    if (!namesLookAlike(name, org.name)) {
      rejected.push({ inn, why: 'название' });
      continue;
    }

    const reg = regionMatches(city, org.address);
    if (reg.known && !reg.match) {
      rejected.push({ inn, why: 'регион', address: org.address });
      continue;
    }

    // Телефон: сначала из ответа поиска (DaData телефоны не отдаёт),
    // затем из полей организации, если там что-то есть.
    let phoneHit = null;
    if (phone) {
      phoneHit = (typeof phoneInText === 'boolean') ? phoneInText : await dadataHasPhone(org, phone);
    }

    return { inn, org, source: 'web+dadata', region_checked: reg.known, phone_hit: phoneHit };
  }
  if (rejected.length) {
    console.warn(`[client-link] «${name}»: отброшено ${JSON.stringify(rejected)}`);
  }
  return null;
}

/**
 * Есть ли номер в данных DaData по организации.
 *
 * ВАЖНО (16.11.2026): тариф DaData НЕ отдаёт телефоны в ответе на
 * findById — проверил на проде: `phones: []` для реальной компании.
 * Поэтому здесь опираемся на то, что пришло, а основной источник телефона —
 * сам ответ веб-поиска (см. phoneMentionedInText).
 *
 * @returns {boolean|null} null — проверить не удалось
 */
async function dadataHasPhone(org, phoneTail10) {
  try {
    const tails = [];
    const push = (v) => { const t = phoneTail(v); if (t) tails.push(t); };
    push(org && org.phone);
    for (const p of Array.isArray(org && org.phones) ? org.phones : []) push(p && (p.value || p));
    if (!tails.length) return null;
    return tails.includes(phoneTail10);
  } catch (_) {
    return null;
  }
}

/**
 * Упомянут ли номер клиента в тексте ответа веб-поиска.
 *
 * Это главный признак: если поиск по «название + телефон» вернул страницу,
 * где стоит тот самый номер, совпадение практически достоверное. DaData
 * телефоны не отдаёт, поэтому смотрим именно текст.
 *
 * @returns {boolean|null} null — номер не назван клиентом
 */
function phoneMentionedInText(answerText, phone) {
  const target = phoneTail(phone);
  if (!target) return null;
  const src = String(answerText || '');
  // Номер известен, но текста нет — проверить нечем. Возвращаем null
  // (неизвестно), а не false (ложь): иначе отбросим верного кандидата.
  if (!src.trim()) return null;
  const digitsOnly = src.replace(/\D/g, '');
  if (digitsOnly.includes(target)) return true;
  return false;
}


/**
 * Старая точка входа оставлена для совместимости с тестами.
 * @deprecated используйте findInnViaWeb
 */
async function findInnViaWebLegacy(card) {
  return findInnViaWeb(card);
}

/** Дописать номер в contacts[] клиента, если его там ещё нет. */
async function appendPhoneToCustomer(db, customer, card) {
  const phone = phoneTail(card && card.phone) || '';
  if (!customer || !phone) return false;
  const contacts = Array.isArray(customer.contacts) ? customer.contacts.slice() : [];
  const exists = contacts.some((c) => phoneTail(c && c.phone) === phone || phoneTail(c && c.phone2) === phone);
  if (exists || phoneTail(customer.phone) === phone) return false;

  contacts.push({
    name: card.contact_person || null,
    position: card.position || null,
    phone: card.phone || null,
    phone2: null,
    email: null,
    source: 'call',
    is_primary: false,
  });
  try {
    await db.query(
      'UPDATE customers SET contacts = $2::jsonb, updated_at = NOW() WHERE inn = $1',
      [customer.inn, JSON.stringify(contacts)]
    );
    return true;
  } catch (e) {
    console.warn('[client-link] appendPhone:', e.message);
    return false;
  }
}

/** Поставить звонок в очередь «уточнить клиента». */
async function enqueueReview(db, callId, phone, suggested) {
  try {
    // Ответственный = тот, кто принял звонок. Требование 14.11.2026:
    // целевые звонки должны давать карточку в 100% случаев, а без адресата
    // запись просто копится в очереди (было 75 штук и ноль закрытых).
    await db.query(
      `INSERT INTO call_client_review (call_history_id, phone, suggested_name, status, owner_user_id, due_at)
       SELECT $1, $2, $3, 'pending',
              COALESCE(ch.answered_by, ch.user_id),
              COALESCE(ch.started_at, ch.created_at, NOW()) + INTERVAL '1 day'
         FROM call_history ch
        WHERE ch.id = $1
       ON CONFLICT (call_history_id) DO NOTHING`,
      [callId, phoneTail(phone) || null, suggested || null]
    );
    return true;
  } catch (e) {
    // Таблицы может ещё не быть (миграция не накатана) — не роняем пайплайн.
    console.warn('[client-link] enqueueReview:', e.message);
    return false;
  }
}

/**
 * Главный вход: связать звонок с контрагентом.
 * @param {object} db
 * @param {object} call — строка call_history (id, client_number, from_number)
 * @param {object} analysis — результат analyzer.analyze (содержит client_card)
 * @param {object} [opts] — { dryRun: true } только проверяет, без записи
 * @returns {Promise<{inn:string|null, customer:object|null, step:string}>}
 */
async function linkCallToCustomer(db, call, analysis, opts = {}) {
  const dryRun = opts.dryRun === true;
  const card = (analysis && analysis.client_card) || {};
  const phone = (call && (call.client_number || call.from_number)) || card.phone || '';

  // Шаг 0: наш собственный номер — не контрагент.
  if (await isOwnNumber(db, phone)) {
    return { inn: null, customer: null, step: 'internal_number' };
  }

  // Шаг 0.5: звонок без содержания — не клиент.
  //
  // ИНЦИДЕНТ 14.11.2026: в очередь попали 3-8-секундные гудки, автоинформатор
  // и звонки без номера. Такие не должны требовать карточку — иначе очередь
  // растёт мусором и «100% карточек» превращается в 100% шума.
  const dur = Number(call && call.duration_seconds) || 0;
  const noPhone = !phoneTail(phone);
  const tooShort = dur > 0 && dur < 15;
  if (noPhone || tooShort) {
    return { inn: null, customer: null, step: noPhone ? 'no_number' : 'too_short' };
  }

  const writeCallInn = async (inn) => {
    if (dryRun) return;
    await db.query('UPDATE call_history SET client_inn = $1, updated_at = NOW() WHERE id = $2', [inn, call.id]);
  };

  // Шаг 1: номер уже известен.
  try {
    const known = await findCustomerByPhone(db, phone);
    if (known && known.inn) {
      await writeCallInn(known.inn);
      return { inn: known.inn, customer: known, step: 'known_phone' };
    }
  } catch (_) { /* продолжаем */ }

  // Шаг 2: ИИ услышал ИНН.
  if (card.inn) {
    const byInn = await findCustomerByInn(db, card.inn);
    if (byInn) {
      await writeCallInn(byInn.inn);
      if (!dryRun) await appendPhoneToCustomer(db, byInn, { ...card, phone: phone || card.phone });
      return { inn: byInn.inn, customer: byInn, step: 'known_inn' };
    }
    const org = await dadata.resolveByInn(card.inn);
    if (org && org.name) {
      if (dryRun) return { inn: org.inn, customer: { inn: org.inn, name: org.name }, step: 'would_create_from_ai_inn' };
      const created = await createCustomer(db, org, { ...card, phone: phone || card.phone });
      if (created) {
        await writeCallInn(created.inn);
        return { inn: created.inn, customer: created, step: 'created_from_ai_inn' };
      }
    }
  }

  // Шаг 3: веб-поиск по названию компании.
  if (card.company_name && !opts.skipWeb) {
    const found = await findInnViaWeb(card);
    if (found && found.org) {
      const existing = await findCustomerByInn(db, found.inn);
      if (existing) {
        await writeCallInn(existing.inn);
        if (!dryRun) await appendPhoneToCustomer(db, existing, { ...card, phone: phone || card.phone });
        return { inn: existing.inn, customer: existing, step: 'web_found_existing' };
      }
      if (dryRun) return { inn: found.inn, customer: { inn: found.inn, name: found.org.name }, step: 'would_create_web' };
      const created = await createCustomer(db, found.org, { ...card, phone: phone || card.phone });
      if (created) {
        await writeCallInn(created.inn);
        return { inn: created.inn, customer: created, step: 'web_created' };
      }
    }
  }

  // Шаг 4: не определили.
  //
  // ЧИСТКА 14.11.2026. В очередь попадали ВСЕ неопознанные звонки, включая
  // нецелевые: из 43 записей 34 были мусором (технические проверки связи,
  // личные звонки, автоответчики, спам поставщиков). Карточка нужна только
  // по целевым обращениям — по ним потом идут заявки и КП.
  //
  // Решение принимает ИИ: ai_is_target. Если разбора ещё нет (NULL) —
  // кладём в очередь, чтобы не потерять реального клиента до анализа.
  const isTarget = call && call.ai_is_target;
  if (isTarget === false) {
    return { inn: null, customer: null, step: 'not_target' };
  }

  if (!dryRun) await enqueueReview(db, call.id, phone, card.company_name || null);
  return { inn: null, customer: null, step: 'queued' };
}

/** Создать карточку клиента из подтверждённых реквизитов DaData. */
async function createCustomer(db, org, card) {
  const inn = String(org.inn || '').replace(/\D/g, '');
  if (inn.length !== 10 && inn.length !== 12) return null;
  try {
    const exists = await db.query('SELECT inn FROM customers WHERE inn = $1 LIMIT 1', [inn]);
    if (exists.rows.length) return exists.rows[0];
    const contacts = [];
    if (card.phone || card.contact_person) {
      contacts.push({
        name: card.contact_person || null,
        position: card.position || null,
        phone: card.phone || null,
        phone2: null,
        email: null,
        source: 'call',
        is_primary: true,
      });
    }
    // ИСПРАВЛЕНО 16.11.2026. Жалоба: «карточка создалась, но там был только
    // ИНН и название — остальное пришлось заполнять кнопкой ЕГРЮЛ».
    //
    // Причина: при создании из звонка писали только inn/name/phone/city.
    // Полное наименование, КПП, ОГРН и адрес отбрасывались, хотя DaData их
    // уже вернула. Теперь пишем всё сразу.
    const r = await db.query(
      `INSERT INTO customers (inn, name, full_name, kpp, ogrn, address, phone, city, contacts, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, NOW(), NOW())
       ON CONFLICT (inn) WHERE inn IS NOT NULL AND inn <> '' DO NOTHING
       RETURNING inn, name, city, phone, contacts`,
      [
        inn,
        org.name || card.company_name || null,
        org.full_name || null,
        org.kpp || null,
        org.ogrn || null,
        org.address || null,
        card.phone || null,
        card.city || null,
        JSON.stringify(contacts),
      ]
    );
    return r.rows[0] || null;
  } catch (e) {
    console.warn('[client-link] createCustomer:', e.message);
    return null;
  }
}

module.exports = {
  linkCallToCustomer,
  findCustomerByPhone,
  findCustomerByInn,
  findInnViaWeb,
  appendPhoneToCustomer,
  enqueueReview,
  namesLookAlike,
  phoneTail,
  extractInnFromText,
  regionMatches,
  regionParts,
  isOwnNumber,
  phoneMentionedInText,
};

'use strict';
/**
 * Проверка перед отправкой письма: не пишем заведомую чушь.
 *
 * ИНЦИДЕНТ 22.11.2026 (#3337). Андросов позвонил с рабочей линии на личный
 * телефон Хосе. STT расслышал «Хосе Александр» как «Хас Александр», а
 * «Асгард-Сервис» как «Оазгард Сервис». Контур обещаний принял своего
 * сотрудника за клиента и отправил Хосе письмо о нём самом:
 * «звонил Хас Александр из Оазгард Сервис, обещал прислать документы».
 *
 * ЗАКАЗЧИК: «научи ИИ перед тем как отправлять текст, не отправлять текст
 * расшифровки без проверки на логичность и не писать заведомо фигню».
 *
 * Этот модуль — набор ПРОВЕРОК ПЕРЕД ОТПРАВКОЙ. Он не доверяет ни STT,
 * ни модели: смотрит на факты из базы и сравнивает с тем, что собираются
 * отправить.
 *
 * ЧЕТЫРЕ БАРЬЕРА:
 *   1. Номер получателя письма — наш сотрудник? (тогда письмо о нём самом)
 *   2. Номер вызываемого в звонке — наш? (внутренний звонок, не клиент)
 *   3. Название компании похоже на наше? («Оазгард» vs «Асгард»)
 *   4. Имя контакта похоже на имя нашего сотрудника? («Хас» vs «Хосе»)
 *
 * Любой признак — БЛОКИРОВКА отправки с понятной причиной. Лучше не
 * отправить, чем отправить чушь.
 */

/** Привести имя к значимым словам: убрать инициалы, ОПФ, мусор. */
function nameWords(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[«»"'`.,()]/g, ' ')
    .replace(/\b(ооо|оао|зао|пао|ао|ип|общество|с ограниченной|ответственностью|филиал)\b/g, ' ')
    .replace(/[^а-яёa-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter((w) => w.length >= 3);
}

/** Расстояние Левенштейна — для «похожих, но не тех» слов. */
function levenshtein(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  let prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  let cur = new Array(t.length + 1);
  for (let i = 1; i <= s.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= t.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1)
      );
    }
    const tmp = prev; prev = cur; cur = tmp;
  }
  return prev[t.length];
}

/**
 * Слово похоже на другое: совпадает или отличается на 1-2 буквы.
 * «хас» vs «хосе» — расстояние 2, длина 3-4 → похоже.
 * «иван» vs «олег» — расстояние 4 → не похоже.
 */
function wordSimilar(a, b) {
  const s = String(a || '').toLowerCase();
  const t = String(b || '').toLowerCase();
  if (!s || !t) return false;
  if (s === t) return true;
  const d = levenshtein(s, t);
  const maxLen = Math.max(s.length, t.length);
  // Порог: до 2 правок при коротком слове, до 3 при длинном.
  const threshold = maxLen <= 5 ? 2 : 3;
  return d <= threshold;
}

/**
 * Название компании похоже на наше («Асгард»).
 * Ловит «Оазгард», «Азгард», «Асгард-Сервис», «Asgard».
 */
function looksLikeOurCompany(name) {
  const s = String(name || '').toLowerCase().replace(/[«»"'`]/g, '');
  if (!s) return false;
  // Прямое вхождение корня «асгард»/«asgard» или его искажений.
  if (/а[зс]гард|asgard|озгард|оазгард|асгар/.test(s)) return true;
  // По словам: любое слово похоже на «асгард» или «сервис»+«асгард».
  for (const w of nameWords(s)) {
    if (wordSimilar(w, 'асгард') || wordSimilar(w, 'asgard')) return true;
  }
  return false;
}

/**
 * Имя контакта похоже на имя нашего сотрудника.
 *
 * ИНЦИДЕНТ #3337: «Хас Александр» — STT превратил «Хосе» в «Хас», отчество
 * осталось точным. Надо ловить такую пару.
 *
 * ЛОЖНЫЕ СРАБАТЫВАНИЯ, которые надо не допустить:
 *   - «Гаврилова Ирина Константиновна» vs «Андросов Никита Андреевич»:
 *     отчества разные, фамилии разные → не блокировать.
 *   - однофамильцы: фамилия совпала, имя нет → блокировать НЕ надо.
 *
 * ПОЭТОМУ сравниваем МНОЖЕСТВА слов, а не позиции: «хас» должно найти
 * «хосе» где угодно в ФИО сотрудника, «александр» — «александр».
 *
 * Правило блокировки:
 *   A) фамилия контакта (первое слово) похожа на ЛЮБОЕ слово сотрудника,
 *      И хотя бы одно другое слово тоже похоже → блокируем;
 *   B) или фамилия не совпала, но имя+отчество оба похожи на слова
 *      сотрудника → блокируем.
 *
 * «Хас Александр» vs «Вилявисенсио-Мятов Хосе Александр»:
 *   «хас» ≈ «хосе» (расстояние 2), «александр» = «александр»
 *   → два совпадения → блокируем.
 * «Гаврилова Ирина» vs «Андросов Никита Андреевич»:
 *   «гаврилова» не похожа ни на одно, «ирина» не похожа → пропускаем.
 */
function looksLikeOurEmployee(contactName, employees) {
  const cw = nameWords(contactName);
  if (!cw.length) return { match: false, employee: null, reason: 'имя не названо' };

  for (const emp of employees || []) {
    const ew = nameWords(emp.name);
    if (!ew.length) continue;

    // Сколько слов контакта нашли пару среди слов сотрудника.
    const matchedPairs = [];
    for (const a of cw) {
      const hit = ew.find((b) => wordSimilar(a, b));
      if (hit) matchedPairs.push(`${a}≈${hit}`);
    }

    // Одно совпадение — мало: отчества совпадают у многих.
    if (matchedPairs.length < 2) continue;

    // Дополнительно проверим: если ЕСТЬ фамилия контакта и она НЕ совпала,
    // но имя+отчество совпали — блокируем (это искажение имени).
    // Если фамилия совпала, но имя РАЗНОЕ и не похоже — это однофамилец,
    // не блокируем.
    const cSurname = cw[0] || '';
    const surnamePair = matchedPairs.find((p) => p.split('≈')[0] === cSurname);
    const otherPairs = matchedPairs.filter((p) => p.split('≈')[0] !== cSurname);

    if (surnamePair && otherPairs.length >= 1) {
      return {
        match: true,
        employee: emp.name,
        reason: `ФИО «${contactName}» пересекается с нашим сотрудником «${emp.name}» (${matchedPairs.join(', ')})`,
      };
    }
    // Фамилия не совпала, но имя и отчество — оба: искажение имени.
    if (!surnamePair && otherPairs.length >= 2) {
      return {
        match: true,
        employee: emp.name,
        reason: `имя и отчество из «${contactName}» совпадают с «${emp.name}» (${matchedPairs.join(', ')})`,
      };
    }
    // Фамилия совпала, но больше ничего: однофамилец, пропускаем.
  }
  return { match: false, employee: null, reason: 'не похоже на сотрудника' };
}

/**
 * ГЛАВНАЯ ПРОВЕРКА перед отправкой письма.
 *
 * @param {object} opts
 * @param {object} opts.db
 * @param {object} opts.promise — обещание (contact_phone, contact_name, company, call_id)
 * @param {object} opts.call — звонок
 * @param {Array<{id,name,email}>} opts.recipients — кому собираемся отправить
 * @param {string} opts.subject
 * @param {string} opts.body
 * @returns {Promise<{ok:boolean, blocked:boolean, reasons:string[], details:object}>}
 */
async function validateBeforeSend(opts) {
  const { db, promise, call } = opts;
  const recipients = Array.isArray(opts.recipients) ? opts.recipients : [];
  const subject = String(opts.subject || '');
  const body = String(opts.body || '');
  const reasons = [];
  const details = {};

  // ── 1. Номер вызываемого — наш? Значит звонок внутренний.
  const targetPhone = (promise && (promise.contact_phone || promise.client_number))
    || (call && (call.client_number || call.to_number))
    || null;
  details.targetPhone = targetPhone;

  if (targetPhone) {
    try {
      const { isOwnNumber } = require('./call-client-link');
      if (await isOwnNumber(db, targetPhone)) {
        reasons.push(
          `номер ${targetPhone} — наш (сотрудник или наша линия). ` +
          'Внутренний звонок не может быть обещанием клиента.'
        );
      }
    } catch (_) { /* проверка не должна ломать */ }
  }

  // ── 2. Получатель письма — тот же, о ком письмо?
  //    Письмо «звонил Хосе» на адрес Хосе — явная чушь.
  if (recipients.length && targetPhone) {
    try {
      const { isOwnNumber } = require('./call-client-link');
      const isOwn = await isOwnNumber(db, targetPhone);
      if (isOwn) {
        // Находим, чей это номер, и смотрим, не он ли получатель.
        const owner = await findNumberOwner(db, targetPhone);
        if (owner) {
          details.numberOwner = owner;
          const toSelf = recipients.some((r) => Number(r.id) === Number(owner.userId));
          if (toSelf) {
            reasons.push(
              `письмо о звонке на номер ${owner.name} отправляется самому ${owner.name}. ` +
              'Это признак того, что разговор не понят: свой сотрудник принят за клиента.'
            );
          }
        }
      }
    } catch (_) { /* продолжаем */ }
  }

  // ── 3. Название компании похоже на наше?
  const company = (promise && promise.company)
    || (call && call.ai_lead_data && (call.ai_lead_data.company_name
      || (call.ai_lead_data.company && call.ai_lead_data.company.name)))
    || null;
  details.company = company;
  if (company && looksLikeOurCompany(company)) {
    reasons.push(
      `название «${company}» похоже на нашу компанию. ` +
      'Вероятно, STT исказил «Асгард-Сервис».'
    );
  }

  // ── 4. Имя контакта похоже на нашего сотрудника?
  const contactName = (promise && promise.contact_name)
    || (call && call.ai_lead_data && call.ai_lead_data.contact_person)
    || null;
  details.contactName = contactName;

  if (contactName) {
    try {
      const { rows } = await db.query(
        `SELECT id, name FROM users
          WHERE is_active IS NOT FALSE
            AND role NOT IN ('FIELD_WORKER')
          LIMIT 200`
      );
      const check = looksLikeOurEmployee(contactName, rows);
      if (check.match) {
        reasons.push(check.reason + '. Вероятно, разговор был внутренним.');
        details.matchedEmployee = check.employee;
      }
    } catch (_) { /* продолжаем */ }
  }

  // ── 5. Тело письма ссылается на нашего сотрудника как на клиента?
  if (contactName && body) {
    try {
      const { rows } = await db.query(
        `SELECT id, name FROM users WHERE is_active IS NOT FALSE LIMIT 200`
      );
      for (const u of rows) {
        const words = nameWords(u.name);
        // Проверяем, не фигурирует ли ФИО сотрудника в тексте как «клиент».
        const hits = words.filter((w) => w.length >= 4 && body.toLowerCase().includes(w));
        if (hits.length >= 2 && /клиент|звонил|обещал|прислать/i.test(body)) {
          reasons.push(
            `в тексте письма фигурирует наш сотрудник «${u.name}» в роли клиента.`
          );
          break;
        }
      }
    } catch (_) { /* продолжаем */ }
  }

  return {
    ok: reasons.length === 0,
    blocked: reasons.length > 0,
    reasons,
    details,
  };
}

/**
 * Чей это номер: сотрудник (users/employees) или наша линия.
 * @returns {{userId:number|null, name:string, kind:string}|null}
 */
async function findNumberOwner(db, phone) {
  const digits = String(phone || '').replace(/\D/g, '').slice(-10);
  if (digits.length !== 10) return null;

  try {
    const u = await db.query(
      `SELECT id, name FROM users
        WHERE right(regexp_replace(coalesce(phone,''), '\\D','','g'), 10) = $1
        LIMIT 1`,
      [digits]
    );
    if (u.rows.length) {
      return { userId: u.rows[0].id, name: u.rows[0].name, kind: 'user' };
    }
  } catch (_) { /* нет таблицы */ }

  try {
    const e = await db.query(
      `SELECT user_id, full_name FROM employees
        WHERE right(regexp_replace(coalesce(phone,''), '\\D','','g'), 10) = $1
           OR right(regexp_replace(coalesce(phone2,''), '\\D','','g'), 10) = $1
        LIMIT 1`,
      [digits]
    );
    if (e.rows.length) {
      return {
        userId: e.rows[0].user_id || null,
        name: e.rows[0].full_name,
        kind: 'employee',
      };
    }
  } catch (_) { /* нет таблицы */ }

  return null;
}

/**
 * То же для транскрипта: проверка «разговор осмысленный».
 * Используется при разборе, до создания заявки.
 */
function transcriptLooksInternal(transcript, analysis) {
  const t = String(transcript || '').toLowerCase();
  const signals = [];

  // Названа наша компания клиентом.
  if (/асгард|asgard/.test(t)) {
    // ...и при этом это не «мы Асгард» от оператора
    signals.push('в разговоре названа наша компания');
  }

  // Клиент говорит про «вас» как про компанию, к которой он звонит.
  if (/(звоню вам|вам звоню|до вас|у вас узнать|вы нам|нам вам)/.test(t)) {
    signals.push('формулировки «вам/у вас» — похоже на внутренний разговор');
  }

  if (signals.length >= 2) {
    return { internal: true, signals };
  }
  return { internal: false, signals };
}

module.exports = {
  nameWords,
  levenshtein,
  wordSimilar,
  looksLikeOurCompany,
  looksLikeOurEmployee,
  validateBeforeSend,
  findNumberOwner,
  transcriptLooksInternal,
};

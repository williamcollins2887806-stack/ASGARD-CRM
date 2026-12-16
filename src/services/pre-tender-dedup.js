'use strict';

/**
 * Единая защита от дублей заявок (pre_tender_requests).
 *
 * ЗАЧЕМ. Заявки создаются в ШЕСТИ местах, а дедупликация стояла только в
 * двух (call-analyzer и pre-tender-service). Остальные четыре вставляли
 * строку без проверки. Из-за этого клиент, который сначала позвонил, а
 * потом написал письмо, заводил две заявки.
 *
 * Живой пример (23.11.2026): #1024 «Нижегородский автокомпонент» из звонка
 * 20.11 и #1027 из письма 23.11 — один клиент, две карточки в маркетплейсе.
 *
 * КАК ПОЛЬЗОВАТЬСЯ. Перед INSERT:
 *
 *   const dupId = await findDuplicatePreTender(db, {
 *     phone: contactPhone, inn: customerInn,
 *     name: customerName, email: customerEmail
 *   });
 *   if (dupId) {
 *     await appendToPreTender(db, dupId, { ...новые данные... });
 *     return dupId;                    // вставку НЕ делаем
 *   }
 *
 * Логика поиска живёт в SQL-функции find_duplicate_pre_tender (V513):
 * ИНН → телефон по 10 цифрам → точное название → корень названия → почта.
 * Здесь только тонкая обёртка, чтобы не дублировать условия по JS.
 */

/**
 * Ищет открытую заявку того же клиента.
 * @returns {Promise<number|null>} id найденной заявки или null
 */
async function findDuplicatePreTender(db, { phone, inn, name, email, days = 30 } = {}) {
  // Пустые значения не должны доходить до SQL: у NULL сравнение даёт NULL,
  // но пустая строка в name нормализуется в NULL — на это рассчитываем.
  try {
    const r = await db.query(
      `SELECT find_duplicate_pre_tender($1, $2, $3, $4, $5) AS id`,
      [phone || null, inn || null, name || null, email || null, days]
    );
    const id = r.rows[0] && r.rows[0].id;
    return id ? Number(id) : null;
  } catch (err) {
    // Функции может не быть, если миграция ещё не применена. Падать из-за
    // этого нельзя: лучше создать заявку, чем потерять обращение клиента.
    if (/does not exist/i.test(err.message)) {
      console.warn('[dedup] find_duplicate_pre_tender недоступна:', err.message);
      return null;
    }
    throw err;
  }
}

/**
 * Дописывает данные в найденную заявку вместо создания новой.
 *
 * Правило: пустое поле заполняем, непустое НЕ перетираем — у существующей
 * заявки данные могли быть уточнены человеком вручную. Описание работ
 * дописываем через пустую строку, чтобы не склеивать два текста в один.
 */
async function appendToPreTender(db, preTenderId, data = {}) {
  if (!preTenderId) return null;

  const sets = [];
  const params = [preTenderId];

  const fill = (column, value) => {
    if (value === undefined || value === null || String(value).trim() === '') return;
    params.push(value);
    sets.push(`${column} = COALESCE(NULLIF(${column}, ''), $${params.length})`);
  };

  fill('contact_phone', data.phone);
  fill('customer_email', data.email);
  fill('customer_inn', data.inn);
  fill('contact_person', data.contactPerson);
  fill('work_location', data.location);

  // Телефон в заявке мог быть пустым при создании из письма — если клиент
  // позвонил, номер надо записать именно туда, иначе следующий звонок
  // снова не найдёт заявку.
  if (data.summary) {
    params.push(String(data.summary).slice(0, 4000));
    sets.push(`work_description = CASE
        WHEN COALESCE(work_description, '') = '' THEN $${params.length}
        ELSE work_description || E'\\n\\n' || $${params.length}
      END`);
  }

  if (data.hasDocuments) {
    sets.push(`has_documents = true`);
  }

  sets.push(`updated_at = NOW()`);

  try {
    await db.query(
      `UPDATE pre_tender_requests SET ${sets.join(', ')} WHERE id = $1`,
      params
    );
    return preTenderId;
  } catch (err) {
    console.warn('[dedup] appendToPreTender #' + preTenderId + ':', err.message);
    return preTenderId;
  }
}

/**
 * Совмещённый вызов: найти дубль и, если он есть, дописать данные.
 * Удобно там, где вставка делается одной строкой.
 * @returns {Promise<number|null>} id существующей заявки или null (можно вставлять)
 */
async function resolveExistingPreTender(db, { phone, inn, name, email, summary, location, contactPerson, hasDocuments } = {}) {
  const dupId = await findDuplicatePreTender(db, { phone, inn, name, email });
  if (!dupId) return null;
  await appendToPreTender(db, dupId, { phone, inn, email, summary, location, contactPerson, hasDocuments });
  return dupId;
}

module.exports = {
  findDuplicatePreTender,
  appendToPreTender,
  resolveExistingPreTender
};

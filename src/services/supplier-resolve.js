'use strict';

const { validCounterpartyInn, isStubOrgName, digitsInn } = require('./counterparty-inn');
const { mirrorSupplierIdToCustomer } = require('./customer-from-supplier');

/**
 * D-322: единая точка «найти или завести поставщика» по распознанным реквизитам.
 * ═══════════════════════════════════════════════════════════════════════════
 * Заказчик 21.10.2026: «если поставщика нет, то пусть он заводит карточку сам.
 * То же самое, когда человек на вкладке согласования счёта отправляет заявку —
 * должен добавить поставщика, если такого нет».
 *
 * Проблема была в том, что при отсутствии карточки `supplier_id` оставался пуст:
 *   • в платёжке не было реквизитов (бухгалтерия вбивала руками);
 *   • в реестре счёт висел без контрагента в справочнике.
 * Реквизиты при этом В СКАНЕ ЕСТЬ — их просто не разбирали из табличной формы
 * платёжного поручения (см. invoice-extract.js, D-322).
 *
 * Правила:
 *   • ищем по ИНН (строго), затем по нормализованному имени;
 *   • НЕ перезаписываем существующую карточку — только дозаполняем пустые поля
 *     (реквизиты могли быть введены вручную и точнее, чем OCR);
 *   • наш собственный ИНН поставщиком не бывает (D-319) — fail-closed;
 *   • всё в одной транзакции, чтобы не создать двух карточек при гонке.
 */

/**
 * Нормализовать имя организации для сравнения.
 *
 * V483b (жалоба заказчика 11.11.2026: «название ооо интернет решения и интернет
 * решения ооо»). Организационная форма в счетах стоит ПО-РАЗНОМУ:
 *   «ООО "ИНТЕРНЕТ РЕШЕНИЯ"»         — префикс;
 *   «Интернет Решения, ООО»          — СУФФИКС через запятую (форма 1С/ЭДО);
 *   «Общество с ограниченной ответственностью "ИНТЕРНЕТ РЕШЕНИЯ"».
 * Старый код снимал только ПРЕФИКС, поэтому «Интернет Решения, ООО» не
 * находил карточку — и контрагент выглядел «не из CRM».
 *
 * Теперь снимаем форму с ОБЕИХ сторон, чтобы сравнение было честным.
 */
function normOrgName(v) {
  const LEGAL = 'общество\\s+с\\s+ограниченной\\s+ответственностью|ооо'
    + '|акционерное\\s+общество|ао|пао|зао|оао|ип|индивидуальный\\s+предприниматель';
  return String(v || '')
    .toLowerCase()
    // Все виды кавычек → прямые: ёлочки, типографские “”, одиночные, апостроф.
    .replace(/[«»"'`“”„‟‘’]/g, '"')
    .replace(/\s+/g, ' ')
    // Префикс: «ООО », «Общество с ограниченной ответственностью ».
    .replace(new RegExp(`^(${LEGAL})\\s*`, 'i'), '')
    // Суффикс: «, ООО», « ООО» в конце (после снятия кавычек и пробелов).
    .replace(new RegExp(`[\\s,.]*(${LEGAL})\\s*$`, 'i'), '')
    .replace(/^[\s,.]+|[\s,.]+$/g, '')
    // Кавычки могли остаться «голыми» после снятия формы: `"интернет решения"`.
    .replace(/^"+|"+$/g, '')
    // ДЕФЕКТ (найден 23.11.2026 по дублю «УК МАГИСТР»):
    //   «ООО "УК "МАГИСТР"» → `ук "магистр`   ← кавычка ОСТАЛАСЬ внутри
    //   «ООО "УК МАГИСТР"»  → `ук магистр`    ← её не было
    // Ключи расходились, findSupplier не находил карточку и заводил дубль
    // без ИНН (пустышку). Снятие только внешних кавычек (`^"` / `"$`) не
    // ловит внутреннюю: она окружена буквами, а не краем строки.
    //
    // Почему убираем ВСЕ кавычки, а не «парные»: в названиях они несут только
    // оформление («УК «МАГИСТР»», «ТД "Башпромторг"»), а OCR ставит их
    // произвольно и непарно. Для сопоставления карточек кавычка — шум;
    // для отображения остаётся исходное `name`. Это же правило уже
    // применялось в SQL-сверке аудита (regexp_replace(..., '["«»\s]', '')).
    .replace(/"/g, '')
    /* D-574 (07.12.2026): «ВсеИнструменты.ру» / «ВСЕИНСТРУМЕНТЫ.РУ» / «Все инструменты»
       — одно юрлицо (ИНН 7722753969), но OCR ставит пробел и точку произвольно.
       Для сопоставления карточек пробелы, точки и дефисы внутри названия — шум:
       без этого «всеинструменты.ру» и «все инструменты» оставались разными ключами
       и плодили карточки. Для отображения исходное `name` не меняется. */
    .replace(/[\s.\-\u00a0]+/g, '')
    .trim();
}

/**
 * Найти существующего поставщика по распознанным полям.
 * @returns {Promise<object|null>}
 */
async function findSupplier(db, { inn, name }) {
  const digits = String(inn || '').replace(/\D/g, '');
  if (digits && (digits.length === 10 || digits.length === 12)) {
    const byInn = await db.query(
      `SELECT * FROM suppliers WHERE inn=$1 AND deleted_at IS NULL ORDER BY id LIMIT 1`, [digits]);
    if (byInn.rows[0]) return byInn.rows[0];
    // ИНН мог быть записан с пробелами/в другом поле.
    const loose = await db.query(
      `SELECT * FROM suppliers
        WHERE deleted_at IS NULL AND regexp_replace(coalesce(inn,''), '\\D', '', 'g') = $1
        ORDER BY id LIMIT 1`, [digits]);
    if (loose.rows[0]) return loose.rows[0];
  }
  const nm = normOrgName(name);
  if (nm && nm.length >= 3) {
    /* D-574 (07.12.2026, жалоба бухгалтерии): «в СРМ много карточек ВсеИнструменты,
       ИНН один». Карточки копились потому, что поиск шёл ТОЛЬКО по `name`:
       справочник псевдонимов (`name_aliases`) и эталон (`canonical_name`) в базе
       были, но здесь не читались. Счёт с написанием, не встречавшимся в поле
       `name`, промахивался мимо существующей карточки и заводил пустышку без ИНН.
       Теперь сравниваем ещё и с псевдонимами и эталонным именем. */
    const all = await db.query(
      `SELECT id, name, canonical_name, name_aliases, inn
         FROM suppliers WHERE deleted_at IS NULL LIMIT 5000`);
    const matchAny = (r) => {
      if (normOrgName(r.name) === nm) return true;
      if (r.canonical_name && normOrgName(r.canonical_name) === nm) return true;
      const al = Array.isArray(r.name_aliases) ? r.name_aliases : [];
      return al.some((a) => typeof a === 'string' && normOrgName(a) === nm);
    };
    const candidates = all.rows.filter(matchAny);
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      // D-322: несколько карточек с ОДНИМ именем, но РАЗНЫМИ ИНН — это разные
      // юрлица (на проде у «Безопасность Труда» ИНН 1651037757 и 3017052355).
      // Сопоставление по имени здесь запрещено: привязали бы чужую карточку,
      // и в платёжку ушли бы чужие реквизиты. Выбираем только при совпадении ИНН.
      if (digits) {
        const exact = candidates.find((r) => String(r.inn || '').replace(/\D/g, '') === digits);
        if (exact) return exact;
      }
      /* D-574 (07.12.2026): раньше здесь был безусловный `return null` —
         «неоднозначно, завёдем новую». На деле это и был генератор дублей:
         счёт без распознанного ИНН (OCR часто его теряет) попадал в группу
         из нескольких одинаковых имён и создавал ещё одну карточку без ИНН.
         Так у «Безопасности Труда» появилось 20 пустышек рядом с эталоном.

         Правильный компромисс — не гадать между РАЗНЫМИ юрлицами, но и не
         размножать пустышки:
           • если среди кандидатов есть РОВНО ОДНА карточка без ИНН —
             значит это и есть та самая «наша», ещё не дозаполненная; берём её
             (позже ensureSupplier дозаполнит ИНН из счёта);
           • если все кандидаты с РАЗНЫМИ ИНН — это разные юрлица, не угадываем;
           • если ИНН нет ни у кого и карточек больше одной — тоже не угадываем.
         Возвращаем null только в последних двух случаях. */
      const withoutInn = candidates.filter((r) => !String(r.inn || '').trim());
      if (withoutInn.length === 1 && candidates.length > 1) return withoutInn[0];
      return null;   // неоднозначно — лучше завести новую карточку с верным ИНН
    }
  }
  return null;
}

/**
 * Найти или создать поставщика. Дозаполняет ТОЛЬКО пустые поля.
 * @param {object} db
 * @param {object} parsed — результат extractInvoice (inn, kpp, bik, rs, ks, bank_name, counterparty_name)
 * @param {object} [opts] — { ownInn, createdBy }
 * @returns {Promise<{id:number|null, created:boolean, reason?:string}>}
 */
async function ensureSupplier(db, parsed, opts) {
  const o = opts || {};
  const own = digitsInn(o.ownInn);
  const innRaw = digitsInn(parsed && parsed.inn);
  // Невалидный checksum / мусор — не пишем ИНН в карточку (имя можно завести без ИНН).
  const inn = validCounterpartyInn(innRaw) ? innRaw : '';
  const name = String((parsed && parsed.counterparty_name) || '').trim();

  // Наш ИНН поставщиком быть не может — иначе рождается «мы сами себе поставщик».
  if (own && innRaw && innRaw === own) return { id: null, created: false, reason: 'own_inn' };
  if (!name && !inn) return { id: null, created: false, reason: 'no_data' };
  // D-370 + isStubOrgName: заглушка OCR — НЕ контрагент.
  if (isStubOrgName(name)) {
    return { id: null, created: false, reason: 'stub_name' };
  }
  // D-569: OCR/tesseract часто даёт ИНН без имени. Карточку по ИНН всё равно
  // находим — имя подтянется из справочника; новую без имени не создаём.
  if (!name) {
    if (!inn && !innRaw) return { id: null, created: false, reason: 'no_data' };
    const byInn = await findSupplier(db, { inn: inn || innRaw, name: '' });
    if (byInn) return { id: byInn.id, created: false, reason: 'inn_only', name: byInn.name };
    return { id: null, created: false, reason: 'no_name' };
  }

  const existing = await findSupplier(db, { inn: inn || innRaw, name });
  if (existing) {
    // Дозаполняем пустые реквизиты: ручные значения НЕ затираем (они точнее OCR).
    const patch = [];
    const vals = [];
    const setIfEmpty = (col, val) => {
      const cur = existing[col];
      if (cur != null && String(cur).trim() !== '') return;
      if (val == null || String(val).trim() === '') return;
      vals.push(val);
      patch.push(`${col}=$${vals.length}`);
    };
    setIfEmpty('inn', inn || null);
    setIfEmpty('kpp', parsed.kpp || null);
    setIfEmpty('bik', parsed.bik || null);
    setIfEmpty('rs', parsed.rs || null);
    setIfEmpty('ks', parsed.ks || null);
    setIfEmpty('bank_name', parsed.bank_name || null);
    if (patch.length) {
      vals.push(existing.id);
      await db.query(`UPDATE suppliers SET ${patch.join(', ')}, updated_at=NOW() WHERE id=$${vals.length}`, vals);
    }
    // V499: каждое встреченное написание попадает в справочник псевдонимов.
    // Это то, что позволяет группировать «ООО «УК «МАГИСТР»» и «ООО «Учебный
    // комбинат «Магистр»» в одну карточку: строка их не сведёт, а псевдоним —
    // сводит. Ошибка записи псевдонима НЕ ломает основной поток.
    try {
      const cp = require('./counterparty-name');
      await cp.rememberAlias(db, { inn: inn || innRaw, name, source: 'invoice' });
      await cp.syncSupplierIdentity(db, existing.id, { aliasRaw: name, inn: inn || innRaw });
    } catch (_) { /* справочник псевдонимов не критичен для создания счёта */ }
    try {
      await mirrorSupplierIdToCustomer(db, existing.id, { ownInn: own });
    } catch (_) { /* зеркало не ломает основной поток */ }
    return { id: existing.id, created: false, filled: patch.length };
  }

  // Создаём.
  try {
    const ins = await db.query(
      `INSERT INTO suppliers(name, inn, kpp, bik, rs, ks, bank_name, created_at, updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,NOW(),NOW()) RETURNING id`,
      [name.slice(0, 250), inn || null, parsed.kpp || null, parsed.bik || null,
        parsed.rs || null, parsed.ks || null, parsed.bank_name || null]);
    const newId = ins.rows[0].id;
    // V499: новое написание — в справочник псевдонимов.
    try {
      const cp = require('./counterparty-name');
      await cp.rememberAlias(db, { inn: inn || innRaw, name, source: 'invoice' });
    } catch (_) { /* не критично */ }
    try {
      await mirrorSupplierIdToCustomer(db, newId, { ownInn: own });
    } catch (_) { /* ignore */ }
    return { id: newId, created: true };
  } catch (e) {
    // Уникальность по ИНН/имени могла сработать в гонке — перечитываем.
    const again = await findSupplier(db, { inn: inn || innRaw, name }).catch(() => null);
    if (again) {
      try { await mirrorSupplierIdToCustomer(db, again.id, { ownInn: own }); } catch (_) { /* ignore */ }
      return { id: again.id, created: false, reason: 'race' };
    }
    return { id: null, created: false, reason: 'insert_failed: ' + (e && e.message) };
  }
}

module.exports = { ensureSupplier, findSupplier, normOrgName };

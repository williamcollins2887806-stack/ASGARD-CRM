'use strict';

/**
 * src/services/contacts-store.js
 *
 * V499: запись контактов контрагента в карточку.
 *
 * ЗАДАЧА (заказчик 17.11.2026): «несколько email — выпадающий выбор плюс
 * добавить свой; контактное лицо — иногда есть, иногда нет, надо учитывать».
 *
 * ГДЕ ХРАНИМ:
 *   • `suppliers.email` / `suppliers.phone` — основной контакт (как было);
 *   • `supplier_contacts` (V150 + V499) — все встреченные адреса и люди.
 *     Модель V150 — «контактное лицо»: full_name, role, phone, email.
 *
 * ПРАВИЛО, КОТОРОЕ НЕЛЬЗЯ НАРУШАТЬ: ручной ввод не затирается автоматикой.
 * Приоритет источников: manual > contract > dadata > invoice > excel.
 * Если человек поправил почту в карточке руками, следующий OCR не должен
 * вернуть туда адрес из счёта.
 */

const { logError } = require('../lib/log-error');
const { normEmail, normPhone } = require('./counterparty-contacts');

/** Приоритет источника: чем больше, тем авторитетнее. */
const SOURCE_RANK = { manual: 50, contract: 40, dadata: 30, invoice: 20, excel: 10 };

function rank(src) {
  return SOURCE_RANK[String(src || '').toLowerCase()] || 0;
}

/**
 * Записать контакты контрагента.
 *
 * @param {object} db
 * @param {number} supplierId
 * @param {object} contacts — { email, phone, contact_person, emails[], phones[] }
 * @param {object} [opts] — { source: 'invoice'|'manual'|..., overwrite: boolean }
 * @returns {Promise<{written:{email:boolean,phone:boolean,person:boolean}, skipped:string[]}>}
 */
async function storeContacts(db, supplierId, contacts, opts) {
  const o = opts || {};
  const source = String(o.source || 'invoice').toLowerCase();
  const out = { written: { email: false, phone: false, person: false }, skipped: [] };
  if (!supplierId) { out.skipped.push('no_supplier'); return out; }

  const c = contacts || {};
  const emails = [...new Set(
    [].concat(Array.isArray(c.emails) ? c.emails : [], c.email || [])
      .map(normEmail).filter(Boolean))];
  const phoneObjs = (Array.isArray(c.phones) && c.phones.length)
    ? c.phones
    : (c.phone ? [{ e164: c.phone }] : []);
  const person = String(c.contact_person || '').trim() || null;

  let sup;
  try {
    const r = await db.query(
      `SELECT id, name, email, phone, contact_source FROM suppliers WHERE id=$1 AND deleted_at IS NULL`,
      [supplierId]);
    sup = r.rows[0];
  } catch (e) {
    logError(null, '[contacts] чтение карточки', e, { supplierId });
    out.skipped.push('read_failed');
    return out;
  }
  if (!sup) { out.skipped.push('no_supplier'); return out; }

  // ── Основные поля карточки ───────────────────────────────────────────────
  // Дозаполняем только пустое, либо перезаписываем, если новый источник
  // авторитетнее записанного (ручное > счёт).
  const curSrc = String(sup.contact_source || '').toLowerCase();
  const mayOverwrite = o.overwrite === true || (curSrc && rank(source) > rank(curSrc));

  const patch = [];
  const vals = [];
  const set = (col, val) => { vals.push(val); patch.push(`${col}=$${vals.length}`); };

  const curEmail = normEmail(sup.email);
  if (emails.length && !curEmail) {
    set('email', emails[0]);
    out.written.email = true;
  } else if (emails.length && mayOverwrite && curEmail !== emails[0]) {
    set('email', emails[0]);
    out.written.email = true;
  } else if (emails.length && curEmail && curEmail !== emails[0]) {
    out.skipped.push('email_exists');
  }

  const curPhoneDigits = String(sup.phone || '').replace(/\D/g, '').slice(-10);
  const firstPhone = phoneObjs.map((p) => normPhone(p.e164 || p.raw || p)).filter(Boolean)[0];
  if (firstPhone && !curPhoneDigits) {
    set('phone', firstPhone.e164);
    out.written.phone = true;
  } else if (firstPhone && mayOverwrite && curPhoneDigits !== firstPhone.digits10) {
    set('phone', firstPhone.e164);
    out.written.phone = true;
  } else if (firstPhone && curPhoneDigits) {
    out.skipped.push('phone_exists');
  }

  if (patch.length) {
    if (rank(source) >= rank(curSrc)) {
      set('contact_source', source);
    }
    vals.push(supplierId);
    try {
      await db.query(`UPDATE suppliers SET ${patch.join(', ')}, updated_at=NOW() WHERE id=$${vals.length}`, vals);
    } catch (e) {
      logError(null, '[contacts] запись карточки', e, { supplierId });
      out.skipped.push('update_failed');
    }
  }

  // ── Множественные контакты ───────────────────────────────────────────────
  for (const email of emails) {
    try {
      const ins = await db.query(
        `INSERT INTO supplier_contacts (supplier_id, full_name, email, source, is_primary)
         VALUES ($1,$2,$3,$4,false)
         ON CONFLICT (supplier_id, lower(email)) WHERE COALESCE(email,'') <> '' DO NOTHING
         RETURNING id`,
        [supplierId, person || '', email, source]);
      if (!ins.rows[0]) out.skipped.push(`dup_email:${email}`);
    } catch (e) {
      // Индекс мог не встать на старой базе — fallback на проверку вручную.
      try {
        const ex = await db.query(
          `SELECT id FROM supplier_contacts WHERE supplier_id=$1 AND lower(email)=lower($2) LIMIT 1`,
          [supplierId, email]);
        if (!ex.rows[0]) {
          await db.query(
            `INSERT INTO supplier_contacts (supplier_id, full_name, email, source) VALUES ($1,$2,$3,$4)`,
            [supplierId, person || '', email, source]);
        } else out.skipped.push(`dup_email:${email}`);
      } catch (e2) {
        logError(null, '[contacts] вставка почты', e2, { supplierId, email });
      }
    }
  }

  for (const p of phoneObjs) {
    const n = normPhone(p.e164 || p.raw || p);
    if (!n) continue;
    try {
      await db.query(
        `INSERT INTO supplier_contacts (supplier_id, full_name, phone, source)
         VALUES ($1,$2,$3,$4)`,
        [supplierId, person || '', n.e164, source]);
    } catch (e) {
      if (!/duplicate|unique/i.test(String(e && e.message))) {
        logError(null, '[contacts] вставка телефона', e, { supplierId });
      }
    }
  }

  // Контактное лицо без почты/телефона тоже храним: его подставят в письмо.
  if (person) {
    try {
      const ex = await db.query(
        `SELECT id FROM supplier_contacts
          WHERE supplier_id=$1 AND lower(coalesce(full_name,''))=lower($2) LIMIT 1`,
        [supplierId, person]);
      if (ex.rows[0]) {
        await db.query(
          `UPDATE supplier_contacts SET email = COALESCE(NULLIF(email,''), $2),
                  updated_at=NOW() WHERE id=$1`,
          [ex.rows[0].id, emails[0] || null]);
        out.written.person = true;
      } else {
        await db.query(
          `INSERT INTO supplier_contacts (supplier_id, full_name, email, source)
           VALUES ($1,$2,$3,$4)`,
          [supplierId, person, emails[0] || null, source]);
        out.written.person = true;
      }
    } catch (e) {
      logError(null, '[contacts] запись контактного лица', e, { supplierId });
    }
  }

  return out;
}

/**
 * Все контакты контрагента для модалки запроса закрывающих.
 * @returns {Promise<{emails:string[], phones:string[], persons:string[], primary_email:string|null}>}
 */
async function listContacts(db, supplierId) {
  const empty = { emails: [], phones: [], persons: [], primary_email: null };
  if (!supplierId) return empty;
  try {
    const { rows } = await db.query(
      `SELECT full_name, email, phone, is_primary, source
         FROM supplier_contacts WHERE supplier_id=$1
        ORDER BY is_primary DESC, (source='manual') DESC, id`, [supplierId]);
    const sup = await db.query(`SELECT email, phone FROM suppliers WHERE id=$1`, [supplierId]);
    const emails = [];
    const phones = [];
    const persons = [];
    for (const r of rows) {
      const e = normEmail(r.email);
      if (e && !emails.includes(e)) emails.push(e);
      const p = r.phone ? normPhone(r.phone) : null;
      if (p && !phones.includes(p.e164)) phones.push(p.e164);
      const nm = String(r.full_name || '').trim();
      if (nm && !persons.includes(nm)) persons.push(nm);
    }
    const cardEmail = normEmail(sup.rows[0] && sup.rows[0].email);
    if (cardEmail && !emails.includes(cardEmail)) emails.unshift(cardEmail);
    const cardPhone = sup.rows[0] && sup.rows[0].phone ? normPhone(sup.rows[0].phone) : null;
    if (cardPhone && !phones.includes(cardPhone.e164)) phones.unshift(cardPhone.e164);
    return { emails, phones, persons, primary_email: cardEmail || emails[0] || null };
  } catch (e) {
    logError(null, '[contacts] список', e, { supplierId });
    return empty;
  }
}

module.exports = { storeContacts, listContacts, SOURCE_RANK };

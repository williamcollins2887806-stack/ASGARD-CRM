'use strict';
/**
 * ОТВЕТСТВЕННЫЙ ЗА КАРТОЧКУ КЛИЕНТА (14.11.2026).
 *
 * Требование: «если ИИ не смог понять, кто звонил, крон звонящему. Но если
 * ответил один и перевёл на другого — карточку заполняет ПОСЛЕДНИЙ».
 *
 * Кто ответил на звонок — не всегда тот, кто говорил с клиентом:
 * при переводе разговор продолжает другой сотрудник, и именно он знает,
 * что за компания звонила. Поэтому порядок:
 *   1) последний УСПЕШНЫЙ перевод (pbx_call_legs, role transfer_*, outcome
 *      bridged) — берём target_addr (это users.id, проверено на проде);
 *   2) иначе answered_by;
 *   3) иначе user_id (кому звонок был назначен).
 *
 * Второе требование: крон ОДИН раз в рабочие часы собирает все звонки без
 * карточек и шлёт каждому ответственному ОДНО уведомление со счётом,
 * а не по уведомлению на звонок.
 */

/** Найти, кто последним принял разговор после перевода. */
async function lastTransferRecipient(db, callId) {
  if (!callId) return null;
  try {
    // ВАЖНО (14.11.2026): pbx_call_legs.call_id — это pbx_uid звонка, НЕ
    // call_history.id. Проверено на проде: leg 1791745983.36 ↔ ch.pbx_uid
    // 1791745983.36 (ch.id при этом 2849). Раньше связь шла по id и переводы
    // просто не находились — карточку получал первый ответивший.
    const r = await db.query(
      `SELECT l.target_addr, l.ended_at, l.started_at
         FROM pbx_call_legs l
         JOIN call_history ch ON ch.pbx_uid = l.call_id
        WHERE ch.id = $1
          AND l.role IN ('transfer_blind', 'transfer_consult')
          AND COALESCE(l.outcome, 'bridged') NOT IN ('no_answer', 'busy', 'failed', 'cancel')
        ORDER BY COALESCE(l.ended_at, l.started_at) DESC NULLS LAST, l.leg_seq DESC
        LIMIT 1`,
      [callId]
    );
    const addr = r.rows[0] && r.rows[0].target_addr;
    if (!addr) return null;
    const digits = String(addr).replace(/\D/g, '');
    if (!digits) return null;
    // target_addr — users.id (проверено: 3471 = Тумаева В.А.).
    const u = await db.query('SELECT id, name FROM users WHERE id = $1::int LIMIT 1', [digits]);
    return u.rows[0] || null;
  } catch (e) {
    console.warn('[client-card-queue] lastTransferRecipient:', e.message);
    return null;
  }
}

/**
 * Ответственный за карточку по звонку.
 * @returns {Promise<{user_id:number|null, name:string|null, reason:string}>}
 */
async function resolveResponsible(db, call) {
  if (!call) return { user_id: null, name: null, reason: 'no_call' };

  const transferred = await lastTransferRecipient(db, call.id);
  if (transferred) {
    return { user_id: transferred.id, name: transferred.name, reason: 'transfer' };
  }
  const answered = call.answered_by || null;
  if (answered) {
    const u = await db.query('SELECT id, name FROM users WHERE id = $1 LIMIT 1', [answered]);
    if (u.rows[0]) return { user_id: u.rows[0].id, name: u.rows[0].name, reason: 'answered' };
  }
  if (call.user_id) {
    const u = await db.query('SELECT id, name FROM users WHERE id = $1 LIMIT 1', [call.user_id]);
    if (u.rows[0]) return { user_id: u.rows[0].id, name: u.rows[0].name, reason: 'assigned' };
  }
  return { user_id: null, name: null, reason: 'nobody' };
}

/**
 * Клиент считается «настоящим» звонком, если разговор состоялся.
 * Гудки и автоинформатор карточку не требуют (класс мусора, разобранный
 * 14.11.2026: 24 из 75 записей очереди были короче 15 секунд).
 */
function isCardWorthyCall(call) {
  const dur = Number(call && call.duration_seconds) || 0;
  return dur >= 15;
}

module.exports = { resolveResponsible, lastTransferRecipient, isCardWorthyCall };

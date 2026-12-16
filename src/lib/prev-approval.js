/**
 * src/lib/prev-approval.js
 *
 * «Этот счёт уже согласовывали, а теперь он вернулся» — один источник правды
 * для десктопа и телефона.
 *
 * Заказчик 14.12.2026: «проверить, будет ли видно директором, что его уже
 * согласовывали ранее, что это переделка». До этой правки переподача счёта
 * стирала прошлое решение директора, и счёт приходил как новый.
 *
 * Данные пишет `approvalService.resubmit` в колонки `prev_*` таблицы
 * payment_invoices (V561) ровно в тот момент, когда стирает текущее решение.
 * Здесь только собираем из них человеческую строку — чтобы на двух экранах
 * не получилось двух разных формулировок.
 */

/** «Сторожев А.А.» — так же, как в наклейке «Согласовано» в других карточках. */
function shortPersonName(full) {
  const s = String(full || '').trim();
  if (!s) return '';
  const parts = s.split(/\s+/);
  if (parts.length === 1) return parts[0];
  const fam = parts[0];
  const initials = parts.slice(1)
    .map((p) => (p ? p[0].toUpperCase() + '.' : ''))
    .join('');
  return initials ? `${fam} ${initials}` : fam;
}

/** 07.12.2026 */
function fmtDate(v) {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}`;
}

/**
 * Признак и подпись «переделка».
 *
 * @param {object} row — строка payment_invoices (или уже собранный объект)
 * @returns {object} {
 *   is_resubmit, resubmit_count, prev_approved_by, prev_approved_name,
 *   prev_approved_short, prev_approved_at, prev_approved_label,
 *   prev_dir_comment, prev_return_comment, prev_return_by_name, prev_return_at,
 *   rework_label   // готовая строка для баннера или null
 * }
 */
function prevApprovalOf(row) {
  const r = row || {};
  const count = Number(r.resubmit_count || 0) || 0;
  const prevBy = r.prev_dir_approved_by || null;
  const prevAt = r.prev_dir_approved_at || null;
  const prevName = r.prev_dir_approved_name || null;
  const short = shortPersonName(prevName);

  const parts = [];
  if (prevAt) {
    parts.push(short ? `ранее согласовал ${short}` : 'ранее согласовано');
    parts.push(fmtDate(prevAt));
  }
  const prevLabel = parts.filter(Boolean).join(' · ') || null;

  // Счёт «переделка», если он уже проходил переподачу ИЛИ в нём есть след
  // прошлого согласования/возврата. Одного счётчика мало: счета, переподатые
  // до V561, счётчик получили бэкфиллом, а prev_* у них пустые.
  const isResubmit = count > 0 || !!(prevBy || prevAt);

  let reworkLabel = null;
  if (isResubmit) {
    const n = count > 1 ? ` (${count}-й раз)` : '';
    if (prevLabel) {
      reworkLabel = `ПЕРЕДЕЛКА${n}: ${prevLabel}`;
    } else if (count > 0) {
      reworkLabel = `ПЕРЕДЕЛКА${n}: счёт подают заново после возврата`;
    }
  }

  return {
    is_resubmit: isResubmit,
    resubmit_count: count,
    last_resubmit_at: r.last_resubmit_at || null,
    prev_approved_by: prevBy,
    prev_approved_name: prevName,
    prev_approved_short: short || null,
    prev_approved_at: prevAt,
    prev_approved_label: prevLabel,
    prev_dir_comment: r.prev_dir_comment || null,
    prev_return_comment: r.prev_return_comment || null,
    prev_return_by_name: r.prev_return_by_name || null,
    prev_return_at: r.prev_return_at || null,
    rework_label: reworkLabel,
  };
}

module.exports = { prevApprovalOf, shortPersonName, fmtDate };

'use strict';

/**
 * Сверка суммы позиций счёта с итогом заявки.
 *
 * Зачем. OCR/ИИ иногда теряет строку (кейс #368: 5 из 6 позиций → 37 000
 * при итоге 48 000). Раньше pipeline_check только предупреждал, а согласование
 * и оплата шли дальше. Бухгалтерия платит по `amount` (итог), но дырявая
 * номенклатура ломает обоснование, ОБС-письмо и разноску.
 *
 * Правило:
 *   • позиций нет / пустой массив — НЕ стоп (много счетов без расшифровки);
 *   • позиции есть — сумма должна совпасть с gross ИЛИ с net (gross−vat)
 *     в пределах 1 копейки (OCR часто кладёт суммы без НДС).
 *
 * Счёт при блоке НЕ удаляется и НЕ меняет статус: остаётся draft /
 * awaiting_dir / pending_payment, пока человек не поправит позиции.
 */

const TOL = 0.01;
const CODE = 'items_sum_mismatch';

function parseLines(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw == null) return [];
  if (typeof raw === 'string') {
    try {
      const j = JSON.parse(raw);
      return Array.isArray(j) ? j : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

function lineSum(l) {
  if (!l || typeof l !== 'object') return 0;
  // Явная сумма строки: sum / amount / total / total_price (как в procurement UI).
  for (const k of ['sum', 'amount', 'total', 'total_price']) {
    if (l[k] != null && l[k] !== '') {
      const v = Number(l[k]);
      if (Number.isFinite(v)) return v;
    }
  }
  // OCR часто кладёт только quantity × unit_price без sum (#373–375).
  const qty = Number(l.quantity != null ? l.quantity : l.qty);
  const price = Number(l.unit_price != null ? l.unit_price : l.price);
  if (Number.isFinite(qty) && Number.isFinite(price) && qty !== 0) return qty * price;
  return 0;
}

function sumLines(raw) {
  return parseLines(raw).reduce((s, l) => s + lineSum(l), 0);
}

/**
 * @param {{amount?:any, vat_amount?:any, line_items_json?:any, line_items?:any}} pay
 * @returns {{ok:boolean, code?:string, message?:string, items_sum:number, amount:number, net:number, n_items:number, matched?:'gross'|'net'|null}}
 */
function checkItemsVsAmount(pay) {
  const lines = parseLines(pay && (pay.line_items_json != null ? pay.line_items_json : pay.line_items));
  const n = lines.length;
  const itemsSum = sumLines(lines);
  const amount = Number(pay && pay.amount);
  const vat = Number(pay && pay.vat_amount) || 0;
  const net = Number.isFinite(amount) ? amount - vat : NaN;

  if (!n) {
    return {
      ok: true,
      items_sum: 0,
      amount: Number.isFinite(amount) ? amount : 0,
      net: Number.isFinite(net) ? net : 0,
      n_items: 0,
      matched: null,
    };
  }

  if (!Number.isFinite(amount) || amount <= 0) {
    // Без итога сверку не делаем — отдельно ловится no_amount / stub.
    return {
      ok: true,
      items_sum: itemsSum,
      amount: 0,
      net: 0,
      n_items: n,
      matched: null,
    };
  }

  /* 15.12.2026, конвейер (#598 Техноавиа, счет Ту-31046):
     позиция «26 компл × 30 409,84 = 790 655,84», а нетто в счёте — 790 655,74.
     Цена за единицу в PDF дана с копейками и УЖЕ округлена, поэтому
     quantity × unit_price законно расходится с суммой строки на
     qty × 0,005. Допуск в 1 копейку такие счета блокировал навсегда:
     позиции не записывались, карточка оставалась «позиций 0», а директор
     видел счёт без расшифровки. Допуск считаем по числу единиц, но
     ограничиваем 0,01 % суммы — реальный недобор строки (5 из 6 позиций,
     кейс #368: 37 000 против 48 000) по-прежнему ниже порога не пройдёт. */
  const roundComp = lines.reduce((s, l) => {
    const q = Math.abs(Number(l && (l.quantity != null ? l.quantity : l.qty)) || 0);
    return s + 0.005 * q + 0.005;
  }, 0);
  const tol = Math.max(TOL, Math.min(roundComp, Math.max(amount * 0.0001, TOL)));

  const matchGross = Math.abs(itemsSum - amount) <= tol;
  const matchNet = Number.isFinite(net) && Math.abs(itemsSum - net) <= tol;
  // V544-fix4b (03.12.2026): счета-ВОЗВРАТЫ (АО «ТРИВИО», #512).
  // В счёте итог отрицательный («Всего к оплате: -7 332,30»), в заявке сумма
  // положительная — человек вводит её как есть. Позиции при этом разобраны
  // верно, со своими знаками (возврат «-4 720», штраф «+3,70»).
  // Сверяем по МОДУЛЮ: смысл один и тот же — та же сумма, тот же документ.
  const matchGrossAbs = Math.abs(Math.abs(itemsSum) - Math.abs(amount)) <= tol;
  const matchNetAbs = Number.isFinite(net) && Math.abs(Math.abs(itemsSum) - Math.abs(net)) <= tol;
  if (matchGross || matchNet || matchGrossAbs || matchNetAbs) {
    return {
      ok: true,
      items_sum: itemsSum,
      amount,
      net: Number.isFinite(net) ? net : amount,
      n_items: n,
      matched: matchGross ? 'gross' : (matchNet ? 'net' : (matchGrossAbs ? 'gross_abs' : 'net_abs')),
    };
  }

  const fmt = (x) => Number(x).toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return {
    ok: false,
    code: CODE,
    message: `Сумма позиций (${fmt(itemsSum)} ₽) не сходится с суммой счёта (${fmt(amount)} ₽). `
      + 'Счёт не потерян — поправьте позиции по PDF и повторите. Согласование и оплата заблокированы.',
    items_sum: itemsSum,
    amount,
    net: Number.isFinite(net) ? net : amount,
    n_items: n,
    matched: null,
  };
}

function assertItemsMatchAmount(pay) {
  const r = checkItemsVsAmount(pay);
  if (r.ok) return r;
  const err = new Error(r.message);
  err.statusCode = 409;
  err.code = CODE;
  err.details = r;
  throw err;
}

/**
 * Пометить строку реестра (если есть) — синий «неполный», причина видна в Doc Hub.
 * Заявку не трогаем: статус и данные остаются.
 */
async function markItemsMismatch(db, pay) {
  if (!db || !pay) return;
  const docId = pay.doc_registry_id || null;
  if (!docId) return;
  try {
    await db.query(
      `UPDATE doc_registry
          SET is_incomplete = true,
              incomplete_reasons = (
                SELECT array_agg(DISTINCT x)
                  FROM unnest(
                    COALESCE(incomplete_reasons, '{}'::text[]) || ARRAY[$2::text]
                  ) AS t(x)
              ),
              updated_at = NOW()
        WHERE id = $1 AND deleted_at IS NULL`,
      [docId, CODE]
    );
  } catch (e) {
    console.warn('[invoice-items-check] mark failed:', e && e.message);
  }
}

/**
 * Снять метку, если позиции снова сходятся (после ручной правки).
 */
async function clearItemsMismatch(db, pay) {
  if (!db || !pay || !pay.doc_registry_id) return;
  try {
    await db.query(
      `UPDATE doc_registry
          SET incomplete_reasons = array_remove(COALESCE(incomplete_reasons, '{}'::text[]), $2),
              is_incomplete = (
                cardinality(array_remove(COALESCE(incomplete_reasons, '{}'::text[]), $2)) > 0
              ),
              updated_at = NOW()
        WHERE id = $1 AND deleted_at IS NULL
          AND COALESCE(incomplete_reasons, '{}'::text[]) @> ARRAY[$2::text]`,
      [pay.doc_registry_id, CODE]
    );
  } catch (e) {
    console.warn('[invoice-items-check] clear failed:', e && e.message);
  }
}

module.exports = {
  CODE,
  TOL,
  parseLines,
  sumLines,
  checkItemsVsAmount,
  assertItemsMatchAmount,
  markItemsMismatch,
  clearItemsMismatch,
};

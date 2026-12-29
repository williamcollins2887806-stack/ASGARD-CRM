'use strict';
/**
 * mimir-verify-gate.js — серверный гейт «проверь за собой, потом отвечай»
 * (D-580, WP2-2.6).
 *
 * Раньше гейт жил inline в `/message` и не применялся в `/confirm`
 * (`runAfterConfirm`): после подтверждения модель говорила «Готово» без
 * проверки, а при нудже `full` не откатывался — текст «готово» уже ушёл
 * в delta. Теперь решение вынесено сюда и используется в обоих местах.
 */

/** Инструменты, которыми модель подтверждает, что запись реально легла. */
const VERIFY_READ_TOOLS = new Set([
  'verify_card_write', 'get_analysis', 'get_smeta', 'get_work', 'card_fields',
  'get_checklist', 'read_contract', 'list_files', 'list_documents',
  'list_shared_drive', 'read_file',
]);

/** Write, у которых read-back встроен в сам вызов (`crm_call`, `close_analysis`). */
const SELF_VERIFIED_WRITES = new Set(['crm_call', 'close_analysis']);

const WRITE_DONE_RE = /(?:готов|записан|создан|выполнен|подтвержд|провер|обновл|сохран)[а-яё]*/iu;

function isVerifyRead(tool) {
  return VERIFY_READ_TOOLS.has(String(tool || ''));
}

function isSelfVerified(tool) {
  return SELF_VERIFIED_WRITES.has(String(tool || ''));
}

/**
 * Решение после итерации без tool_calls.
 *
 * @param {object} st
 * @param {string|null} st.wroteInTurn — имя последнего write за ход
 * @param {boolean} st.verifiedAfterWrite — была ли проверка ПОСЛЕ него
 * @param {boolean} st.verifyNudgeSent — нудж уже отправляли (не больше 1 раза)
 * @param {number} st.now — текущее время
 * @param {number} st.deadline — дедлайн хода
 * @param {string} st.taskLevel — L1|L2|L3
 * @param {boolean} st.l3Finished — исследование L3 закрыто
 * @param {boolean} st.l3FinishNudged — L3-нудж уже отправляли
 * @returns {{action:'continue'|'pass', nudge?:'verify'|'l3', message?:string}}
 */
function decideAfterTurn(st) {
  const s = st || {};
  const canNudge = !s.now || !s.deadline || s.now < s.deadline;
  if (s.wroteInTurn && !s.verifiedAfterWrite && !s.verifyNudgeSent && canNudge) {
    return {
      action: 'continue',
      nudge: 'verify',
      message: '[СЛУЖЕБНО] Перед ответом РП ты выполнил изменение «'
        + String(s.wroteInTurn).slice(0, 60)
        + '», но НЕ проверил, что оно реально записалось. '
        + 'Вызови проверку (verify_card_write по tender_id / session_uid или '
        + 'повторное чтение нужного адреса) и только потом отвечай РП. '
        + 'Если проверка покажет, что не записалось — скажи это прямо.',
    };
  }
  if (s.taskLevel === 'L3' && !s.l3Finished && !s.l3FinishNudged && canNudge) {
    return {
      action: 'continue',
      nudge: 'l3',
      message: '[СЛУЖЕБНО] Это L3 — глубокий разбор. Ты ещё не закрыл исследование '
        + 'и дал короткий ответ. Сначала вызови research_status (что закрыто, '
        + 'что нет), затем research_finish с вердиктом и напиши РП ПОЛНЫЙ '
        + 'развёрнутый отчёт: документы и объёмы, история заказчика, просчёты, '
        + 'риски, что не проверено, вердикт «проходим / не проходим / нужна маржа». '
        + 'Одной строки «Уровень: L3» недостаточно. Запись в карточку не нужна — '
        + 'опиши правку текстом.',
    };
  }
  return { action: 'pass' };
}

/**
 * Нужен ли второй проход после `/confirm`: модель заявила успех, но ни одной
 * проверки после подтверждения не сделала. Возвращает true только если текст
 * действительно похож на «готово/записано».
 */
function confirmNeedsVerify(finalText, verified) {
  if (verified) return false;
  return WRITE_DONE_RE.test(String(finalText || ''));
}

module.exports = {
  VERIFY_READ_TOOLS,
  SELF_VERIFIED_WRITES,
  isVerifyRead,
  isSelfVerified,
  decideAfterTurn,
  confirmNeedsVerify,
};

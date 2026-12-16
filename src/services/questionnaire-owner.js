'use strict';
/**
 * Владелец опросного листа — тот, кто ЗАКОНЧИЛ разговор.
 *
 * ЗАЧЕМ. Клиент часто попадает сначала к одному сотруднику: тот узнаёт
 * вводные и переводит на того, кто ведёт работу. Заполнять лист должен
 * второй — он обсуждал суть. Если переводить некого, владелец первый.
 *
 * ПОЧЕМУ НЕ ПО outcome В pbx_call_legs. Мы уже обожглись (звонок #3334):
 * CDR и DialStatus говорили «NO ANSWER», а разговор состоялся — на транке
 * Mango сигнал ответа до Asterisk доходит не всегда. Единственный надёжный
 * признак — есть ли в РАСШИФРОВКЕ реплики оператора после времени перевода.
 *
 * ТРИ ВЕТКИ
 *   перевёл, второй говорил   -> второй
 *   второй не взял, вернулось  -> первый (перевод не состоялся)
 *   обещал перезвон, никто не говорил -> null (заявка в маркетплейс)
 */

const OPERATOR_SPEAKER_MIN = 1;

/**
 * Сегменты, которые принадлежат оператору (а не клиенту).
 * Канал R = операторская дорожка стерео-записи.
 * speaker >= 2 или transfer_speaker = true — второй/третий сотрудник.
 */
function isOperatorSegment(seg) {
  if (!seg) return false;
  const ch = String(seg.channel || '').toUpperCase();
  const spk = Number(seg.speaker);
  if (seg.transfer_speaker === true) return true;
  if (Number.isFinite(spk) && spk >= OPERATOR_SPEAKER_MIN) return true;
  if (ch === 'R') return true;
  return false;
}

function segStart(seg) {
  const v = seg && seg.start;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t) return null;
    const mm = t.match(/^(\d+):(\d+(?:\.\d+)?)$/);
    if (mm) return parseInt(mm[1], 10) * 60 + parseFloat(mm[2]);
    const n = parseFloat(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Разбирает транскрипт и переводы и говорит, кто владелец листа.
 *
 * @param {object} opts
 * @param {Array}  opts.segments   — transcript_segments из call_history
 * @param {Array}  opts.transfers  — [{at: 'ISO'|Date|sec, userId, name}]
 * @param {number|null} opts.firstAnsweredBy — кто первым снял трубку (answered_by)
 * @param {Date|string|null} opts.callStartedAt — начало записи (для пересчёта)
 * @returns {{userId, name, reason, segmentsAfterTransfer, transfersCount}}
 */
function resolveOwner(opts) {
  const segments = Array.isArray(opts.segments) ? opts.segments : [];
  const transfers = Array.isArray(opts.transfers) ? opts.transfers : [];
  const firstAnsweredBy = opts.firstAnsweredBy || null;

  // Нет переводов — владелец тот, кто ответил. Это самая частая ветка.
  if (!transfers.length) {
    return {
      userId: firstAnsweredBy,
      name: null,
      reason: 'без перевода: владелец — ответивший',
      segmentsAfterTransfer: null,
      transfersCount: 0,
    };
  }

  // Время начала записи: сегменты считаются от него.
  const baseMs = opts.callStartedAt ? new Date(opts.callStartedAt).getTime() : null;

  // Последний состоявшийся перевод определяем по репликам после него.
  // Идём с конца: последний перевод, после которого кто-то говорил, и есть
  // тот, кто закончил разговор.
  const sorted = transfers
    .map((t) => {
      let sec = null;
      if (typeof t.at === 'number') sec = t.at;
      else if (typeof t.atSec === 'number') sec = t.atSec;
      else if (t.at) {
        const ms = new Date(t.at).getTime();
        if (Number.isFinite(ms)) {
          sec = baseMs ? (ms - baseMs) / 1000 : null;
        }
      }
      return { ...t, sec };
    })
    .sort((a, b) => (a.sec == null ? -1 : a.sec) - (b.sec == null ? -1 : b.sec));

  const last = sorted[sorted.length - 1];

  // Если время перевода неизвестно — не гадаем, оставляем первому.
  if (last.sec == null) {
    return {
      userId: firstAnsweredBy,
      name: null,
      reason: 'время перевода неизвестно — владелец ответивший',
      segmentsAfterTransfer: null,
      transfersCount: transfers.length,
    };
  }

  // Реплики оператора ПОСЛЕ последнего перевода (с допуском 1 с: стык).
  const DEAD_ZONE = 1;
  const after = segments.filter((seg) => {
    if (!isOperatorSegment(seg)) return false;
    const t = segStart(seg);
    return t != null && t >= last.sec + DEAD_ZONE;
  });

  if (after.length > 0) {
    // Разговор реально ушёл ко второму — он и владелец.
    return {
      userId: last.userId || null,
      name: last.name || null,
      reason: `перевод состоялся, после него ${after.length} реплик`,
      segmentsAfterTransfer: after.length,
      transfersCount: transfers.length,
    };
  }

  // Перевод был, но после него никто не говорил: либо не взяли, либо
  // разговор вернулся к первому. Владелец — ответивший.
  const spokeAnyOperator = segments.some(isOperatorSegment);
  if (!spokeAnyOperator) {
    // Никто вообще не говорил (автоответчик, обещание перезвонить) —
    // владельца нет, заявка уходит в маркетплейс.
    return {
      userId: null,
      name: null,
      reason: 'никто не говорил — владельца нет, заявка в маркетплейс',
      segmentsAfterTransfer: 0,
      transfersCount: transfers.length,
    };
  }

  return {
    userId: firstAnsweredBy,
    name: null,
    reason: 'перевод не состоялся — владелец ответивший',
    segmentsAfterTransfer: 0,
    transfersCount: transfers.length,
  };
}

module.exports = {
  resolveOwner,
  isOperatorSegment,
  segStart,
};

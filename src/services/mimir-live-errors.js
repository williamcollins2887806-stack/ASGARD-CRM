'use strict';
/**
 * mimir-live-errors.js — классификатор ошибок голосового шлюза Olav (D-580, WP3-3.1).
 *
 * Инцидент недели: 9 отказов за 10 с `insufficient_funds` (на счету шлюза
 * кончились деньги) — каждая сессия оставалась `error:null` в БД, клиенты
 * бесконечно переподключались и слали новые запросы.
 *
 * Терминальная ошибка = повтор не поможет: платёж/ключ/права/модель.
 * На неё: закрыть сессию в БД с error_text, отдать клиенту `terminal:true`,
 * поставить cooldown на новые сессии (чтобы не долбить шлюз).
 */

const TERMINAL_CODES = new Set([
  'insufficient_funds',
  'payment_required',
  'invalid_api_key',
  'unauthorized',
  'forbidden',
  'model_not_allowed',
  'auth',
  'quota_exceeded',
  'billing_hard_limit_reached',
]);

const TERMINAL_HTTP = new Set([401, 402, 403]);

/** Терминальна ли ошибка (по коду ИЛИ HTTP-статусу)? */
function isTerminalCode(code, httpStatus) {
  const c = String(code || '').toLowerCase().trim();
  if (c && TERMINAL_CODES.has(c)) return true;
  const n = Number(httpStatus) || 0;
  if (n && TERMINAL_HTTP.has(n)) return true;
  return false;
}

/**
 * Нормализовать ошибку: вернуть {terminal, code, message, cooldownSec}.
 * @param {{code?:string, type?:string, message?:string, status?:number}} err
 */
function classify(err) {
  const e = err || {};
  const code = String(e.code || e.type || 'upstream').toLowerCase();
  const terminal = isTerminalCode(code, e.status);
  let message = String(e.message || 'Ошибка голосового шлюза');
  if (terminal) {
    if (code === 'insufficient_funds' || code === 'payment_required' || code === 'quota_exceeded' || code === 'billing_hard_limit_reached') {
      message = 'Голосовой шлюз: закончились средства — пополните баланс провайдера';
    } else if (code === 'invalid_api_key' || code === 'auth' || code === 'unauthorized' || code === 'forbidden') {
      message = 'Голосовой шлюз: ключ/доступ недействителен или нет прав на модель';
    } else if (code === 'model_not_allowed') {
      message = 'Голосовой шлюз: модель не разрешена для ключа';
    }
  }
  return {
    terminal,
    code,
    message,
    // Cooldown новых сессий: при нехватке средств — минута, при ключе/правах —
    // тоже минута (повтор бессмысленен, пока админ не поправит).
    cooldownSec: terminal ? 60 : 0,
  };
}

/** Однострочное объяснение для лога и БД. */
function toErrorText(err) {
  const c = classify(err);
  return (c.code ? c.code + ': ' : '') + c.message;
}

module.exports = { TERMINAL_CODES, TERMINAL_HTTP, isTerminalCode, classify, toErrorText };

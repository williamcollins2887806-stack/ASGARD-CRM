'use strict';
/**
 * Роли директоров для решений по счетам (approve/reject).
 * Общий модуль для payment-invoices.js и голосового API voice-realtime.
 */
const DIR_ROLES = Object.freeze(['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV']);
module.exports = { DIR_ROLES };

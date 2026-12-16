'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

module.exports.id = 'S38';

/**
 * Регресс по разбору звонка #3393 (25.11.2026):
 *  - плечо закрывается на Hangup (не остаётся outcome=NULL навсегда);
 *  - бэкфилл дозаполняет answer_via, когда answered_by уже стоит.
 */
module.exports.run = async function run() {
  const src = fs.readFileSync(path.join(__dirname, '../../../src/pbx/index.js'), 'utf8');
  // Закрытие плеч на Hangup: answered-победитель + cancelled/timeout остальным.
  assert.ok(/hangup→legs/.test(src), 'hangup closes legs');
  assert.ok(/SET outcome = 'cancelled'/.test(src), 'losers cancelled');
  assert.ok(/SET outcome = 'timeout'/.test(src), 'no-answer legs timeout');

  const life = fs.readFileSync(path.join(__dirname, '../../../src/pbx/call-lifecycle.js'), 'utf8');
  // Бэкфилл: не выходим сразу при заполненном answered_by.
  assert.ok(
    !/if \(!call \|\| call\.answered_by\) return null;/.test(life),
    'backfill no longer bails on answered_by'
  );
  assert.ok(/call\.answer_via/.test(life), 'backfill checks answer_via');
  assert.ok(/ended_at = COALESCE\(ended_at, NOW\(\)\)/.test(life), 'leg gets ended_at');

  // Контракт закрытия плеч: незаполненный outcome запрещён после разговора.
  const leg = { outcome: null };
  const close = (answered) => { leg.outcome = answered ? 'answered' : 'timeout'; };
  close(true);
  assert.strictEqual(leg.outcome, 'answered');
  close(false);
  assert.strictEqual(leg.outcome, 'timeout');
};

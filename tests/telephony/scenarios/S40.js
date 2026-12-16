'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

module.exports.id = 'S40';

/**
 * Заявка из звонка (#1032/#1033, 25–26.11.2026) создавалась БЕЗ карточки
 * личного канбана: РП видел «Заявка #1033 создана», но в «Мой канбан» пусто.
 *
 * Контракт: если у заявки есть владелец (assigned_to), карточка создаётся
 * в той же транзакции-последовательности, что и заявка.
 */
module.exports.run = async function run() {
  const src = fs.readFileSync(
    path.join(__dirname, '../../../src/services/call-analyzer.js'),
    'utf8'
  );

  // Карточка создаётся в ветке создания заявки из звонка.
  assert.ok(/INSERT INTO personal_kanban_cards/.test(src), 'kanban card insert present');
  assert.ok(/ensureDefaultSubstages\(\s*db,\s*assigneeId,\s*'pre_tender',\s*'new'\)/.test(src),
    'default substage resolved for assignee');
  assert.ok(/ON CONFLICT \(owner_user_id, entity_kind, entity_id\)/.test(src),
    'idempotent card insert');
  assert.ok(/personal_kanban_card_history/.test(src), 'history row written');

  // Карточка только для назначенной заявки: без владельца — маркетплейс.
  assert.ok(/if \(assigneeId\) \{/.test(src), 'card only when assignee known');

  // Падение карточки не должно терять заявку.
  assert.ok(/kanban card for pre-tender failed/.test(src), 'card failure is non-fatal');

  // Дедуп/повторный звонок переоткрывает карточку, а не падает.
  assert.ok(/is_closed = false/.test(src), 'reopen on conflict');

  // Пустой набор — контроль, что регексы не «всегда true».
  assert.ok(!/INSERT INTO personal_kanban_cards/.test(''), 'regex sanity');
};

/**
 * BLOCK 5: ADVANCE REPORTS — Cash expense tracking, returns, closing
 */
'use strict';

const { api, assert, assertOk, assertStatus, assertForbidden,
        assertArray, assertHasFields, assertMatch,
        skip, TEST_USERS } = require('../config');

let workId = null;
let cashId = null;
let returnId = null;

module.exports = {
  name: 'BLOCK 5 — ADVANCE REPORTS',
  tests: [
    // ═══════════════════════════════════════════════
    // Setup
    // ═══════════════════════════════════════════════
    {
      name: 'Setup: create work for advance report',
      run: async () => {
        // FAIL-3 (верификатор L3): /api/works требует object_place — без него
        // Setup падал 400, и все последующие проверки уходили в SKIP
        // (зелёного покрытия 410-заглушек фактически не было).
        const resp = await api('POST', '/api/works', {
          role: 'PM',
          body: {
            work_title: 'Advance Report Work',
            work_status: 'В работе',
            object_place: 'Тестовый объект (autotest)',
          }
        });
        assertOk(resp, 'create work');
        workId = (resp.data?.work || resp.data)?.id;
        assert(workId, 'work id');
      }
    },
    {
      name: 'Setup: create and approve cash request',
      run: async () => {
        if (!workId) skip('No work');
        // Create
        const create = await api('POST', '/api/cash', {
          role: 'PM',
          body: { work_id: workId, amount: 100000, purpose: 'Advance report cycle', type: 'advance' }
        });
        assertOk(create, 'create cash');
        cashId = create.data.id;
        assert(cashId, 'cash id');

        // Approve
        const approve = await api('PUT', `/api/cash/${cashId}/approve`, {
          role: 'DIRECTOR_GEN',
          body: { comment: 'Approved for test' }
        });
        assertOk(approve, 'approve');
      }
    },

    // ═══════════════════════════════════════════════
    // 5.1 Receive advance
    // ═══════════════════════════════════════════════
    {
      name: '5.1.1 PM confirms receipt → status received',
      run: async () => {
        if (!cashId) skip('No cash request');
        const resp = await api('PUT', `/api/cash/${cashId}/receive`, { role: 'PM', body: {} });
        assertOk(resp, 'receive');
        assert(resp.data.success === true, 'receive ok');
      }
    },
    {
      name: '5.1.2 Verify status is received',
      run: async () => {
        if (!cashId) skip('No cash');
        const resp = await api('GET', `/api/cash/${cashId}`, { role: 'PM' });
        assertOk(resp, 'check status');
        assertMatch(resp.data, { status: 'received' }, 'received status');
      }
    },

    // ═══════════════════════════════════════════════
    // 5.2 Отчёт по заявке удалён (D-458) → 410 Gone
    // ═══════════════════════════════════════════════
    {
      name: '5.2.1 POST /:id/expense удалён → 410 contour_removed',
      run: async () => {
        if (!cashId) skip('No cash');
        const resp = await api('POST', `/api/cash/${cashId}/expense`, {
          role: 'PM',
          body: { amount: 15000, description: 'Материалы' }
        });
        assertStatus(resp, 410, 'expense removed');
        assert(resp.data?.error === 'contour_removed', 'error=contour_removed');
        assert(typeof resp.data?.hint === 'string' && resp.data.hint.includes('/api/cash/spend'),
          'подсказка ведёт в единый контур');
      }
    },
    {
      name: '5.2.2 PUT /:id/submit-report удалён → 410 contour_removed',
      run: async () => {
        if (!cashId) skip('No cash');
        const resp = await api('PUT', `/api/cash/${cashId}/submit-report`, { role: 'PM', body: {} });
        assertStatus(resp, 410, 'submit-report removed');
        assert(resp.data?.error === 'contour_removed', 'error=contour_removed');
      }
    },

    // ═══════════════════════════════════════════════
    // 5.3 Возврат на уровне держателя (D-458)
    // ═══════════════════════════════════════════════
    {
      name: '5.3.1 Возврат держателя: POST /api/cash/return',
      run: async () => {
        if (!cashId) skip('No cash');
        const resp = await api('POST', '/api/cash/return', {
          role: 'PM',
          body: { amount: 20000, note: 'Partial return (holder)' }
        });
        assertOk(resp, 'holder return');
        const ret = resp.data?.return;
        assert(ret?.id, 'return id');
        assert(ret.user_id, 'return привязан к держателю (user_id)');
        assert(resp.data.confirmed === false, 'возврат ждёт подтверждения');
        returnId = ret.id;
      }
    },
    {
      name: '5.3.2 Возврат больше баланса → 400 insufficient_balance',
      run: async () => {
        if (!cashId) skip('No cash');
        const resp = await api('POST', '/api/cash/return', {
          role: 'PM',
          body: { amount: 99999999, note: 'Way too much' }
        });
        assertStatus(resp, 400, 'excess return');
        assert(resp.data?.error === 'insufficient_balance', 'error=insufficient_balance');
      }
    },
    {
      name: '5.3.3 Return zero → 400',
      run: async () => {
        if (!cashId) skip('No cash');
        const resp = await api('POST', '/api/cash/return', {
          role: 'PM',
          body: { amount: 0, note: 'Zero return' }
        });
        assertStatus(resp, 400, 'zero return');
      }
    },
    {
      name: '5.3.4 Return negative → 400',
      run: async () => {
        if (!cashId) skip('No cash');
        const resp = await api('POST', '/api/cash/return', {
          role: 'PM',
          body: { amount: -100, note: 'Negative return' }
        });
        assertStatus(resp, 400, 'negative return');
      }
    },

    // ═══════════════════════════════════════════════
    // 5.4 Бухгалтерия подтверждает возврат
    // ═══════════════════════════════════════════════
    {
      name: '5.4.1 Подтверждение держательского возврата → confirmed',
      run: async () => {
        if (!returnId) skip('No return to confirm');
        const resp = await api('PUT', `/api/cash/return/${returnId}/confirm`, {
          role: 'DIRECTOR_GEN',
          body: {}
        });
        assertOk(resp, 'confirm holder return');
      }
    },

    // ═══════════════════════════════════════════════
    // 5.5 Баланс: остатка по заявке больше нет
    // ═══════════════════════════════════════════════
    {
      name: '5.5.1 У заявки нет balance.remainder (единый кошелёк)',
      run: async () => {
        if (!cashId) skip('No cash');
        const resp = await api('GET', `/api/cash/${cashId}`, { role: 'PM' });
        assertOk(resp, 'get detail');
        assert(resp.data.balance === null, 'balance по заявке = null');
        assertHasFields(resp.data, ['status', 'amount'], 'поля заявки на месте');
      }
    },
    {
      name: '5.5.2 Баланс держателя считается единой формулой',
      run: async () => {
        const resp = await api('GET', '/api/cash/my-balance', { role: 'PM' });
        assertOk(resp, 'my-balance');
        assertHasFields(resp.data, ['balance', 'issued', 'cash_payouts_workers', 'own_funds'],
          'поля единого баланса');
      }
    },

    // ═══════════════════════════════════════════════
    // 5.6 Закрытие: архив без гейта остатка (D-458)
    // ═══════════════════════════════════════════════
    {
      name: '5.6.1 Закрытие без force проходит (гейта remainder нет)',
      run: async () => {
        if (!cashId) skip('No cash');
        const resp = await api('PUT', `/api/cash/${cashId}/close`, {
          role: 'DIRECTOR_GEN',
          body: { comment: 'Close (archive)' }
        });
        assertOk(resp, 'close without force');
      }
    },
    {
      name: '5.6.3 Verify closed status',
      run: async () => {
        if (!cashId) skip('No cash');
        const resp = await api('GET', `/api/cash/${cashId}`, { role: 'DIRECTOR_GEN' });
        assertOk(resp, 'check closed');
        assertMatch(resp.data, { status: 'closed' }, 'closed status');
      }
    },

    // ═══════════════════════════════════════════════
    // 5.7 Легаси-путь возврата по заявке (для старых клиентов)
    // ═══════════════════════════════════════════════
    {
      name: '5.7.1 Легаси /:id/return по закрытой заявке больше не ограничен статусом',
      run: async () => {
        if (!cashId) skip('No cash');
        // D-458: путь оставлен для старых клиентов; лимит — баланс держателя,
        // а не статус бумаги. Ноль/отрицательная сумма по-прежнему отсекается.
        const zero = await api('POST', `/api/cash/${cashId}/return`, {
          role: 'PM',
          body: { amount: 0, note: 'After close' }
        });
        assertStatus(zero, 400, 'zero return rejected');
      }
    },

    // ═══════════════════════════════════════════════
    // 5.8 Full cycle: second request
    // ═══════════════════════════════════════════════
    {
      name: '5.8.1 Full cycle: create → approve → receive → return all → close',
      run: async () => {
        if (!workId) skip('No work');
        // Create
        const c = await api('POST', '/api/cash', {
          role: 'PM',
          body: { work_id: workId, amount: 50000, purpose: 'Full cycle 2', type: 'advance' }
        });
        assertOk(c, 'create');
        const id = c.data.id;

        // Approve
        const a = await api('PUT', `/api/cash/${id}/approve`, { role: 'DIRECTOR_GEN', body: {} });
        assertOk(a, 'approve');

        // Receive
        const r = await api('PUT', `/api/cash/${id}/receive`, { role: 'PM', body: {} });
        assertOk(r, 'receive');

        // Return — держательский контур (D-458)
        const ret = await api('POST', '/api/cash/return', {
          role: 'PM',
          body: { amount: 50000, note: 'Full return (holder)' }
        });
        assertOk(ret, 'return all');
        const retId2 = ret.data?.return?.id;
        assert(retId2, 'return id (holder)');

        const confirmRet = await api('PUT', `/api/cash/return/${retId2}/confirm`, {
          role: 'DIRECTOR_GEN',
          body: {}
        });
        assertOk(confirmRet, 'confirm holder return');

        // Close (архив, без force)
        const cl = await api('PUT', `/api/cash/${id}/close`, {
          role: 'DIRECTOR_GEN',
          body: { comment: 'Clean close' }
        });
        assertOk(cl, 'clean close');
      }
    },

    // ═══════════════════════════════════════════════
    // 5.9 Access control
    // ═══════════════════════════════════════════════
    {
      name: '5.9.1 TO cannot view cash detail of other user → 403',
      run: async () => {
        if (!cashId) skip('No cash');
        const resp = await api('GET', `/api/cash/${cashId}`, { role: 'TO' });
        // TO should be denied unless they're the owner
        assert(resp.status === 403 || resp.status === 401, `expected 403, got ${resp.status}`);
      }
    },
    {
      name: '5.9.2 HR cannot approve cash → 403',
      run: async () => {
        if (!workId) skip('No work');
        const c = await api('POST', '/api/cash', {
          role: 'PM',
          body: { work_id: workId, amount: 1000, purpose: 'HR test', type: 'advance' }
        });
        assertOk(c, 'create');
        const resp = await api('PUT', `/api/cash/${c.data.id}/approve`, {
          role: 'HR',
          body: {}
        });
        assertForbidden(resp, 'HR denied approve');
      }
    }
  ]
};

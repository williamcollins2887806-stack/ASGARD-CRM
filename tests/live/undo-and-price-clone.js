'use strict';
/**
 * Живой прогон на КЛОНЕ: правка, откат и честность цен.
 *
 * ── Какие дефекты закрывает (нашёл верификатор 04.12.2026) ──────────────
 * F-1: `undo_last` сам себе писал снимок → снимал его же и «откатывал»
 *      пустоту, отвечая «Откатил». Ложный успех.
 * F-2: `save_to_card(kind='comment')` на открытом анализе писал заметку
 *      БЕЗ снимка — откатить её было нельзя.
 * F-3: веб-поиск перетирал ориентир справочника, и строка получала
 *      `price_status: 'confirmed'` вместо честного `'hint'`.
 *
 * Работает на `asgard_crm_test`, прод не трогает, состояние возвращает.
 *
 * Usage: DB_PASSWORD=123456789 node tests/live/undo-and-price-clone.js
 */
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm_test';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const path = require('path');

let passed = 0;
let failed = 0;
function check(label, ok, note) {
  if (ok) { passed += 1; console.log('PASS ' + label + (note ? ' — ' + note : '')); }
  else { failed += 1; console.log('FAIL ' + label + (note ? ' — ' + note : '')); }
}

(async () => {
  const db = require(path.join(__dirname, '..', '..', 'src', 'services', 'db'));
  const tools = require(path.join(__dirname, '..', '..', 'src', 'services', 'mimir-agent-tools'));
  const stageSvc = require(path.join(__dirname, '..', '..', 'src', 'services', 'mimir-tender-stages'));
  const mtr = require(path.join(__dirname, '..', '..', 'src', 'services', 'mtr-pipeline'));

  await db.query('SELECT 1');

  const sess = (await db.query(
    `SELECT session_uid, tender_id, stage, author_id, stage_state, stage_version
       FROM tkp_quick_sessions
      WHERE stage_state ? 'positions'
      ORDER BY id DESC LIMIT 1`)).rows[0];

  if (!sess) {
    console.log('SKIP: на клоне нет сессий с позициями');
    process.exit(0);
  }

  const uid = String(sess.session_uid);
  const user = { id: Number(sess.author_id) || 1, role: 'ADMIN' };
  const orig = { stage: sess.stage, state: sess.stage_state, version: sess.stage_version };
  console.log('сессия ' + uid + ' (стадия ' + sess.stage + ')');

  const people = async () => {
    const st = await stageSvc.loadStage(db, uid);
    const roles = (st.state.crew && Array.isArray(st.state.crew.roles)) ? st.state.crew.roles : [];
    return roles.reduce((s, r) => s + Number(r.count || 0), 0);
  };
  const snaps = async () => {
    const st = await stageSvc.loadStage(db, uid);
    return Array.isArray(st.state._undo) ? st.state._undo.length : 0;
  };

  try {
    // ── F-1: откат обязан РЕАЛЬНО возвращать предыдущее состояние ────────
    await stageSvc.saveStage(db, uid, {
      stage: 'dv', state: stageSvc.normalizeState({ positions: orig.state.positions || [] })
    });

    const p0 = await people();
    await tools.executeTool(db, user, 'edit_crew',
      { session_uid: uid, roles: [{ role_code: 'worker', count: 7 }] }, {});
    const p1 = await people();
    check('F-1 правка бригады применилась', p1 === 7, 'людей: ' + p1 + ' (было ' + p0 + ')');

    const undo1 = await tools.executeTool(db, user, 'undo_last', { session_uid: uid }, {});
    const p2 = await people();
    check('F-1 undo_last РЕАЛЬНО вернул прежнее число людей',
      p2 === p0, 'было ' + p0 + ' → правка 7 → после отката ' + p2
        + ' | ответ: ' + String(undo1).slice(0, 80));

    // Второй откат подряд должен идти дальше по истории, а не повторять.
    const s2 = await snaps();
    const undo2 = await tools.executeTool(db, user, 'undo_last', { session_uid: uid }, {});
    const s3 = await snaps();
    check('F-1 второй откат не повторяет первый',
      s3 < s2 || /нечего/.test(String(undo2)),
      'снимков было ' + s2 + ', стало ' + s3 + ' | ' + String(undo2).slice(0, 70));

    // ── F-2: заметка на открытом анализе должна откатываться ─────────────
    const beforeNote = await snaps();
    const noteOut = await tools.executeTool(db, user, 'save_to_card',
      { session_uid: uid, kind: 'comment', text: 'проверка отката заметки' }, {});
    const afterNote = await snaps();
    const noteOk = /"ok":true/.test(String(noteOut)) || /rp_notes/.test(String(noteOut));
    check('F-2 заметка на открытом анализе записана', noteOk,
      String(noteOut).slice(0, 90));
    check('F-2 заметка создала снимок для отката',
      !noteOk || afterNote > beforeNote,
      'снимков было ' + beforeNote + ', стало ' + afterNote);

    // ── F-3: приоритет цен ───────────────────────────────────────────────
    // Своя закупка должна побеждать ориентир, ориентир — рынок.
    check('F-3 источник цены не выдумывается при отсутствии БД',
      (await mtr.lookupOwnPrice(null, 'установка АВД')) === null,
      'lookupOwnPrice(null) → null');

    const fakeDb = {
      query: async () => ({ rows: [
        { id: 1, name: 'Кроты гидравлические', unit: 'шт',
          unit_price: 50000, supplier_name: 'ООО Тест', recorded_at: '2026-01-01' },
        { id: 2, name: 'Кроты пневматические', unit: 'шт',
          unit_price: 20000, supplier_name: 'ООО Иное', recorded_at: '2026-02-01' }
      ] })
    };
    const own = await mtr.lookupOwnPrice(fakeDb, 'Кроты гидравлические');
    check('F-3 своя закупка находится по полному совпадению слов',
      !!own && own.price === 50000, JSON.stringify(own));
    const wrong = await mtr.lookupOwnPrice(fakeDb, 'Кроты гидравлические для чисток');
    check('F-3 чужой товар (пневматические) НЕ подставляется как цена',
      !wrong || wrong.price === 50000,
      'вернулось: ' + JSON.stringify(wrong ? { price: wrong.price, name: wrong.product_name } : null));

    // Приоритет: hint не должен затираться вебом (проверяем на resolveMtr
    // с allowWeb:false — цена обязана остаться ориентиром с source='hint').
    if (typeof mtr.resolveMtr === 'function') {
      const rows = await mtr.resolveMtr({
        db: null,
        allowWeb: false,
        needs: [{ name: 'установка гидроструйной очистки (АВД)', unit: 'шт', qty: 1,
          price_hint: 45000, basis: 'method' }]
      });
      const r = (rows && rows[0]) || null;
      check('F-3 ориентир справочника даёт price_status=hint, а не confirmed',
        !!r && r.price_status === 'hint' && r.price_confirmed === false,
        r ? ('price=' + r.price + ' status=' + r.price_status + ' src=' + r.price_source) : 'пусто');
    }
    // ── NEW-3: откат обязан вернуть ДЕНЬГИ, не только состояние ──────────
    // `run_calc`/`edit_finance` пишут `estimate_draft`, а не `stage_state`.
    // Раньше «Откатил» возвращал данные, но цена оставалась новой.
    const { rows: draftBefore } = await db.query(
      'SELECT estimate_draft FROM tkp_quick_sessions WHERE session_uid = $1', [uid]);
    await db.query(
      'UPDATE tkp_quick_sessions SET estimate_draft = $2::jsonb WHERE session_uid = $1',
      [uid, JSON.stringify({ probe: 'NEW-3', totals: { price_no_vat: 111111 } })]);

    const p3Before = await people();
    await tools.executeTool(db, user, 'edit_crew',
      { session_uid: uid, roles: [{ role_code: 'worker', count: 3 }] }, {});
    const p3After = await people();
    await tools.executeTool(db, user, 'undo_last', { session_uid: uid }, {});
    const p3Restored = await people();

    const { rows: draftAfter } = await db.query(
      'SELECT estimate_draft FROM tkp_quick_sessions WHERE session_uid = $1', [uid]);
    const probeKept = !!(draftAfter[0] && draftAfter[0].estimate_draft
      && draftAfter[0].estimate_draft.probe === 'NEW-3');

    check('NEW-3 откат вернул людей', p3Restored === p3Before,
      'было ' + p3Before + ' → 3 → ' + p3Restored);
    check('NEW-3 откат НЕ съел чужие деньги (estimate_draft вне правки бригады)',
      probeKept, probeKept ? 'черновик на месте' : 'ЧЕРНОВИК СМЕТЫ ПОТЕРЯН');

    // ── NEW-4: make_excel (не трогает state) не оставляет мусорный снимок ─
    const s4Before = await snaps();
    await tools.executeTool(db, user, 'make_excel',
      { session_uid: uid, kind: 'dv' }, {});
    const s4After = await snaps();
    check('NEW-4 инструмент без записи в state не плодит снимков',
      s4After <= s4Before, 'снимков было ' + s4Before + ', стало ' + s4After);

    // ── NEW-6: отказ не должен двигать версию (ложный 409 у формы РП) ────
    const vBefore = (await db.query(
      'SELECT stage_version FROM tkp_quick_sessions WHERE session_uid = $1', [uid])).rows[0];
    await tools.executeTool(db, user, 'edit_crew', { session_uid: uid, roles: [] }, {});
    const vAfter = (await db.query(
      'SELECT stage_version FROM tkp_quick_sessions WHERE session_uid = $1', [uid])).rows[0];
    check('NEW-6 отказ не сдвигает версию состояния',
      Number(vAfter.stage_version) === Number(vBefore.stage_version),
      'было ' + vBefore.stage_version + ', стало ' + vAfter.stage_version);

    // ── N-5: замок должен отказать второму параллельному писателю ────────
    // Оба читают одну версию, оба пытаются записать — один обязан получить
    // 409, а не молча затоптать чужую правку.
    const cur5 = await stageSvc.loadStage(db, uid);
    const mk = (n) => stageSvc.normalizeState(Object.assign({}, cur5.state,
      { crew: { roles: [{ role_code: 'worker', role: 'Слесарь', count: n }] } }));
    const results = await Promise.allSettled([
      stageSvc.saveStage(db, uid, { stage: cur5.stage, state: mk(4), expectedVersion: cur5.version }),
      stageSvc.saveStage(db, uid, { stage: cur5.stage, state: mk(9), expectedVersion: cur5.version })
    ]);
    const okCount = results.filter((r) => r.status === 'fulfilled').length;
    const conflict = results.some((r) => r.status === 'rejected'
      && Number(r.reason && r.reason.statusCode) === 409);
    check('N-5 одновременная запись: один прошёл, второй получил 409',
      okCount === 1 && conflict,
      'успешных ' + okCount + ', конфликт 409: ' + conflict);

    // ── NEW-1/NEW-2: отказ с «нестандартным» префиксом не плодит снимок ──
    // `run_calc` отвечает «Сессия …», `request_docs` — «нечего запрашивать».
    // Первая версия разбирала текст ответа и не знала этих префиксов.
    const sNBefore = await snaps();
    await tools.executeTool(db, user, 'run_calc', { session_uid: uid }, {});
    await tools.executeTool(db, user, 'request_docs', { session_uid: uid }, {});
    const sNAfter = await snaps();
    check('NEW-1/2 отказы run_calc и request_docs не оставляют фантомных снимков',
      sNAfter === sNBefore, 'снимков было ' + sNBefore + ', стало ' + sNAfter);

    // ── NEW-7: откат НЕ должен стирать смету, посчитанную позже ────────────
    // Боевой порядок: правка бригады на анализе → расчёт → «верни как было».
    // Снимок хранил `estimate_draft: null`, и откат обнулял цену.
    await tools.executeTool(db, user, 'edit_crew',
      { session_uid: uid, roles: [{ role_code: 'worker', count: 6 }] }, {});
    await db.query(
      'UPDATE tkp_quick_sessions SET estimate_draft = $2::jsonb WHERE session_uid = $1',
      [uid, JSON.stringify({ probe: 'NEW-7', totals: { price_no_vat: 5275116 } })]);
    const undo7 = await tools.executeTool(db, user, 'undo_last', { session_uid: uid }, {});
    const draft7 = (await db.query(
      'SELECT estimate_draft FROM tkp_quick_sessions WHERE session_uid = $1', [uid])).rows[0];
    const draftKept = !!(draft7 && draft7.estimate_draft
      && draft7.estimate_draft.probe === 'NEW-7');
    check('NEW-7 откат не стирает смету, посчитанную после снимка',
      draftKept,
      draftKept ? 'смета на месте (5275116)'
        : 'СМЕТА СТЁРТА: ' + JSON.stringify(draft7 && draft7.estimate_draft));

    // ── NEW-11: параллельная правка денег не теряется молча ───────────────
    // Два одновременных `edit_finance` (маржа 20 и 55) раньше оба отвечали
    // «ok», а в базе оставалась одна — вторая правка исчезала. Причина:
    // замок сверял ВЕРСИЮ, прочитанную уже после данных (TOCTOU). Теперь
    // условие — «данные в базе те же, от которых я считал» (CAS).
    //
    // Считаем деньги только в просчёте: доводим карточку до `calc_plan`,
    // иначе оба вызова откажет денежный гейт и проверка станет фикцией.
    for (const step of ['tech', 'decision', 'done', 'calc_plan']) {
      const c = await stageSvc.loadStage(db, uid);
      if (c.stage === 'calc_plan') break;
      await stageSvc.saveStage(db, uid, { stage: step, state: c.state });
    }
    await tools.executeTool(db, user, 'run_calc', { session_uid: uid }, {});

    const [f1, f2] = await Promise.all([
      tools.executeTool(db, user, 'edit_finance',
        { session_uid: uid, patch: { margin_pct: 20 } }, {}),
      tools.executeTool(db, user, 'edit_finance',
        { session_uid: uid, patch: { margin_pct: 55 } }, {})
    ]);
    const okFin = [f1, f2].filter((x) => /"ok":true/.test(String(x))).length;
    const refusedFin = [f1, f2].filter((x) => /^нельзя/.test(String(x))).length;

    // Критерий — не «ровно один ok» (при сериализации пулом оба законны),
    // и не значение маржи (в `totals` лежит производное после наценки).
    // Важно одно: НЕ ПОТЕРЯТЬ правку. Значит успешный ответ обязан
    // соответствовать тому, что лежит в базе, а не «одной из двух».
    // Проверяем через get_smeta: цена, которую видит РП, должна быть
    // ценой последнего успешного вызова, а не чужой.
    const okVersions = [f1, f2]
      .filter((x) => /"ok":true/.test(String(x)))
      .map((x) => { try { return Number(JSON.parse(String(x)).version) || 0; } catch (_) { return 0; } })
      .sort((a, b) => b - a);
    const dbVer = Number((await db.query(
      'SELECT stage_version FROM tkp_quick_sessions WHERE session_uid = $1', [uid])).rows[0]
      .stage_version) || 0;

    // Победивший вызов записал последним — его версия равна версии в базе
    // (или на 1 меньше, если после него прошла ещё одна служебная запись).
    const winnerConsistent = okVersions.length === 0
      || okVersions[0] === dbVer || okVersions[0] === dbVer - 1;

    check('NEW-11 одновременная правка денег не теряется',
      winnerConsistent && (okFin + refusedFin === 2),
      'успешных ' + okFin + ', отказов ' + refusedFin
        + ', версии успешных ' + okVersions.join('/') + ', в базе ' + dbVer);

  } finally {
    try {
      await db.query(
        `UPDATE tkp_quick_sessions
            SET stage = $2, stage_state = $3::jsonb, stage_version = $4
          WHERE session_uid = $1`,
        [uid, orig.stage, JSON.stringify(orig.state), orig.version]);
      console.log('состояние сессии ' + uid + ' восстановлено');
    } catch (e) {
      console.log('ВНИМАНИЕ: не удалось восстановить сессию — ' + String(e.message || '').slice(0, 120));
    }
    try { await db.end(); } catch (_) { /* пул закрыт */ }
  }

  console.log('\n=== ИТОГ ===');
  console.log(failed ? `ПРОВАЛОВ: ${failed}` : `ВСЁ ЗЕЛЁНОЕ: ${passed} проверок`);
  process.exit(failed ? 1 : 0);
})();

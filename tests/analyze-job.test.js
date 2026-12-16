'use strict';
/**
 * analyze-job: begin/conflict/cancel/commit — с мок-БД.
 */

const path = require('path');
const aj = require(path.join(__dirname, '..', 'src', 'services', 'analyze-job'));

let pass = 0;
let fail = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { pass += 1; console.log('PASS ' + name); })
    .catch((e) => { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); });
}
function eq(a, b, msg) {
  if (a !== b) throw new Error((msg || '') + ` expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

/** Минимальный in-memory db.query для analyze-job. */
function mockDb(seed) {
  const state = {
    session: Object.assign({
      session_uid: 's1',
      tender_id: 99,
      author_id: 1,
      stage: 'read',
      stage_state: {},
      stage_version: 1,
      status: 'active'
    }, seed && seed.session),
    review: seed && seed.review
      ? seed.review
      : { id: 7, report_json: {} }
  };
  return {
    _state: state,
    async query(sql, params) {
      const s = String(sql);
      if (/FROM tkp_quick_sessions WHERE session_uid/.test(s) && /SELECT/.test(s)) {
        return { rows: [Object.assign({}, state.session)] };
      }
      if (/UPDATE tkp_quick_sessions/.test(s) && /RETURNING stage_version/.test(s)) {
        state.session.stage_state = typeof params[1] === 'string'
          ? JSON.parse(params[1]) : params[1];
        state.session.stage_version += 1;
        return {
          rows: [{
            stage_version: state.session.stage_version,
            stage_state: state.session.stage_state
          }]
        };
      }
      if (/UPDATE tkp_quick_sessions/.test(s)) {
        state.session.stage_state = typeof params[1] === 'string'
          ? JSON.parse(params[1]) : params[1];
        return { rows: [] };
      }
      if (/FROM tender_rp_reviews/.test(s)) {
        return { rows: [Object.assign({}, state.review)] };
      }
      if (/UPDATE tender_rp_reviews SET report_json/.test(s)) {
        state.review.report_json = typeof params[0] === 'string'
          ? JSON.parse(params[0]) : params[0];
        return { rows: [] };
      }
      return { rows: [] };
    }
  };
}

async function main() {
  await check('readJob пустой state → null', () => {
    eq(aj.readJob({}), null);
    eq(aj.readJob(null), null);
  });

  await check('readJob достаёт _analyze_job', () => {
    const j = aj.readJob({ _analyze_job: { status: 'running', pct: 10 } });
    eq(j.status, 'running');
    eq(j.pct, 10);
  });

  await check('STALE_MINUTES задан', () => {
    ok(Number(aj.STALE_MINUTES) >= 15, 'stale window');
  });

  await check('beginAnalyze ставит running', async () => {
    const db = mockDb();
    const r = await aj.beginAnalyze(db, 's1');
    eq(r.ok, true);
    eq(r.job.status, 'running');
    ok(db._state.session.stage_state._analyze_job.status === 'running');
  });

  await check('второй beginAnalyze → conflict (как 409)', async () => {
    const db = mockDb();
    await aj.beginAnalyze(db, 's1');
    const r2 = await aj.beginAnalyze(db, 's1');
    eq(r2.ok, false);
    eq(r2.conflict, true);
    ok(r2.job && r2.job.status === 'running');
  });

  await check('cancelAnalyze помечает error/Отменено', async () => {
    const db = mockDb();
    await aj.beginAnalyze(db, 's1');
    const r = await aj.cancelAnalyze(db, 's1');
    eq(r.ok, true);
    eq(r.cancelled, true);
    eq(r.job.status, 'error');
    ok(/Отмен/.test(r.job.error || r.job.message || ''), 'текст отмены');
  });

  await check('commitAnalyzeToReview мержит mtr/questions/visit/incomplete', async () => {
    const db = mockDb();
    const r = await aj.commitAnalyzeToReview(db, 99, {
      summary: 'Суть',
      incomplete: true,
      review_hint: 'недобор',
      questions_for_customer: ['Срок?'],
      mtr_suggestions: [{ name: 'Кислота', qty: 2, unit: 'л' }],
      visit_plan: { mode: 'visits', trip_count: 3, visits: [{ id: 'v1' }] },
      schedule_days: 40,
      state: {
        positions: [{ id: 'p1', name: 'ТО' }],
        schedule: { days: 40 }
      }
    });
    eq(r.ok, true);
    const rj = db._state.review.report_json;
    eq(rj.summary, 'Суть');
    eq(rj.incomplete, true);
    eq(rj.trip_count, 3);
    eq(rj.questions_for_customer[0], 'Срок?');
    eq(rj.mtr_suggestions[0].name, 'Кислота');
    eq(rj.dv_positions[0].id, 'p1');
    eq(rj.schedule_days, 40);
  });

  await check('getAnalyzeStatus running после begin', async () => {
    const db = mockDb();
    await aj.beginAnalyze(db, 's1');
    const st = await aj.getAnalyzeStatus(db, 's1');
    eq(st.ok, true);
    eq(st.running, true);
    eq(st.done, false);
  });

  console.log(`\nanalyze-job: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}

main();

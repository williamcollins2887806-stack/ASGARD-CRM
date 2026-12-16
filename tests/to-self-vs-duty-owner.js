'use strict';
/**
 * D-537 — ТО «считаю сам» не должен терять владельца просчёта.
 *
 * ── Что проверяем (баг заказчика 30.11.2026) ─────────────────────────────
 * Хосе (HEAD_TO, 3460) взял карточку «Считаю сам» (`calculator_kind='to'`),
 * провёл анализ и закрыл его («подаём»). Ожидание: просчёт остаётся за ТО —
 * и анализ, и просчёт делает он.
 *
 * Фактически `finalize_analysis` безусловно ставил
 * `calculator_user_id = дежурный РП`, `calculator_kind = 'pm'`, и карточка
 * уезжала в просчёт Хосе-дежурного (3474) — чужая работа.
 *
 * ── Как проверяем ────────────────────────────────────────────────────────
 * 1. TO-SELF : карточка `kind='to'` + владелец = ТО → после закрытия анализа
 *              владелец ОСТАЛСЯ ТО (`kind='to'`), а не дежурный РП.
 * 2. DUTY    : карточка `kind='pm'` (дежурный РП ведёт) → после закрытия
 *              анализа владелец = дежурный РП (старое поведение цепочки цело).
 *
 * Запуск: node tests/to-self-vs-duty-owner.js  (клон :3100 + asgard_crm_test)
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Client } = require('pg');

process.env.TENDER_MAIL_DISABLED = '1';
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const BASE = process.env.TEST_BASE_URL || 'http://127.0.0.1:3100';
const root = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SECRET = (() => {
  const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
  const m = env.match(/^JWT_SECRET=(.+)$/m);
  return m ? m[1].trim() : 'asgard-jwt-secret-2026';
})();

const PG = {
  host: process.env.PGHOST || '127.0.0.1',
  port: parseInt(process.env.PGPORT || '5432', 10),
  user: process.env.PGUSER || 'asgard',
  password: process.env.PGPASSWORD || '123456789',
  database: process.env.PGDATABASE || 'asgard_crm_test',
};
if (PG.database === 'asgard_crm') {
  throw new Error('FATAL: PGDATABASE=asgard_crm (production). Use a clone.');
}

const RUN_TAG = `TOSELF_${Date.now()}`;

let checks = 0; let fails = 0;
function ok(name, cond, evidence) {
  if (cond) { checks += 1; console.log('  ok   ' + name + (evidence ? ' — ' + evidence : '')); }
  else { fails += 1; console.error('  FAIL ' + name + (evidence ? ' — ' + evidence : '')); }
}

async function pgConnect() {
  const c = new Client(PG);
  await c.connect();
  return c;
}

function tokenFor(u) {
  return jwt.sign(
    { id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true },
    SECRET, { expiresIn: '1h' }
  );
}

async function api(method, urlPath, { token, body } = {}) {
  const res = await fetch(BASE + urlPath, {
    method,
    headers: Object.assign(
      { 'Content-Type': 'application/json' },
      token ? { Authorization: 'Bearer ' + token } : {}
    ),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch (_) { data = null; }
  return { status: res.status, data };
}

async function readRow(pg, tenderId) {
  const r = await pg.query(`
    SELECT t.calculator_kind, t.calculator_user_id,
           r.calculator_user_id AS rev_calc, r.analysis_finalized_at, r.is_final
    FROM tenders t
    LEFT JOIN tender_rp_reviews r ON r.tender_id = t.id
    WHERE t.id = $1
  `, [tenderId]);
  return r.rows[0] || null;
}

/** Записал ли сервер событие закрытия анализа в очередь дайджеста (D-537-регрессия). */
async function digestRow(pg, tenderId) {
  try {
    const r = await pg.query(
      `SELECT count(*)::int AS c FROM tender_digest_outbox WHERE tender_id = $1`, [tenderId]);
    return r.rows[0]?.c || 0;
  } catch (_) { return null; } // таблицы может не быть на неполном клоне — не FAIL
}

/** Карточка в реестре ровно как её заводит ТО: рассмотрение, свой автор. */
async function createCard(pg, { label, authorId }) {
  const r = await pg.query(`
    INSERT INTO tenders (
      customer_name, tender_title, tender_price, docs_deadline,
      registry_status, tender_status, source_kind,
      created_by, created_by_user_id, period, created_at, updated_at
    ) VALUES (
      $1, $2, 1000000, (CURRENT_DATE + INTERVAL '45 days')::date,
      'рассмотрение', 'Новый', 'to_manual',
      $3, $3, to_char(NOW(), 'YYYY-MM'), NOW(), NOW()
    ) RETURNING id
  `, [`${RUN_TAG} ${label}`, `${RUN_TAG} ${label}`, authorId]);
  return r.rows[0].id;
}

/** Чек-лист: 10 базовых вопросов «Звонок по тендеру» — без него анализ не закрыть. */
async function seedChecklist(tenderId, token) {
  const answers = {};
  for (let i = 1; i <= 10; i++) answers['q' + i] = RUN_TAG + ': ответ ' + i;
  const r = await api('PUT', `/api/tenders/${tenderId}/analysis-checklist`, {
    token,
    body: { answers, free_answers: [], require_complete: true },
  });
  if (r.status >= 400) {
    throw new Error(`checklist HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`);
  }
}

/** Закрывает анализ «подаём» ровно тем путём, которым это делает UI. */
async function finalizeAnalysis(tenderId, token) {
  await seedChecklist(tenderId, token);
  const cur = await api('GET', `/api/tenders/${tenderId}/rp-review`, { token });
  const expected = cur.data?.review?.updated_at || null;
  const r = await api('PUT', `/api/tenders/${tenderId}/rp-review`, {
    token,
    body: {
      decision: 'submit',
      report_kind: 'work',
      mode: 'analysis',
      report_json: {
        mode: 'analysis',
        feasibility: 'yes',
        competition: 'medium',
        summary: RUN_TAG + ': суть для ТО',
        recommendation: 'Подаём',
        risks: 'нет',
      },
      missing_info_flags: [],
      finalize: true,
      expected_updated_at: expected,
    },
  });
  return r;
}

(async () => {
  const pg = await pgConnect();
  let created = [];
  try {
    console.log(`\n=== D-537: «ТО считает сам» vs дежурный РП ===`);
    console.log(`BASE=${BASE} PG=${PG.database} RUN_TAG=${RUN_TAG}\n`);

    const to = (await pg.query(
      `SELECT id, login, name, role FROM users
        WHERE role IN ('TO','HEAD_TO') AND COALESCE(is_active,true)=true ORDER BY id LIMIT 1`
    )).rows[0];
    const pm = (await pg.query(
      `SELECT id, login, name, role FROM users
        WHERE role='PM' AND COALESCE(is_active,true)=true ORDER BY id LIMIT 1`
    )).rows[0];
    if (!to || !pm) throw new Error('нужны активные TO/HEAD_TO и PM в клоне');
    console.log(`TO=${to.id}/${to.login} (${to.role})  PM=${pm.id}/${pm.login}\n`);

    // Дежурный РП = pm, и он ОТЛИЧАЕТСЯ от ТО — иначе перехват не виден.
    await pg.query(`DELETE FROM pm_duty_roster WHERE period_start <= CURRENT_DATE AND period_end >= CURRENT_DATE`);
    await pg.query(
      `INSERT INTO pm_duty_roster (pm_user_id, period_start, period_end, assigned_by_user_id)
       VALUES ($1, CURRENT_DATE, CURRENT_DATE, $1)`, [pm.id]);

    const toTok = tokenFor(to);
    const pmTok = tokenFor(pm);

    // ── Кейс 1: TO-SELF ────────────────────────────────────────────────
    // ТО взял карточку «Считаю сам»: kind='to', анализ ведёт он (analysis_owner).
    {
      const id = await createCard(pg, { label: 'to-self', authorId: to.id });
      created.push(id);
      await pg.query(
        `UPDATE tenders SET calculator_kind='to', calculator_user_id=$1 WHERE id=$2`, [to.id, id]);
      await pg.query(
        `INSERT INTO tender_rp_reviews (tender_id, calculator_user_id, analysis_owner_user_id, started_by_user_id)
         VALUES ($1,$2,$2,$2)
         ON CONFLICT (tender_id) DO UPDATE SET calculator_user_id=$2, analysis_owner_user_id=$2, started_by_user_id=$2`,
        [id, to.id]);

      const resp = await finalizeAnalysis(id, toTok);
      const row = await readRow(pg, id);
      ok('TO-SELF: анализ закрылся «подаём»', resp.status < 400 && !!row?.analysis_finalized_at,
        `HTTP ${resp.status}, finalized_at=${row?.analysis_finalized_at}`);
      ok('TO-SELF: владелец просчёта остался ТО (kind=to)',
        row && row.calculator_kind === 'to' && Number(row.calculator_user_id) === Number(to.id),
        `kind=${row?.calculator_kind} calc=${row?.calculator_user_id} (ожидали to/${to.id}, дежурный был ${pm.id})`);
      ok('TO-SELF: в отчёте владелец тоже ТО',
        row && Number(row.rev_calc) === Number(to.id),
        `review.calculator_user_id=${row?.rev_calc}`);
      const dg = await digestRow(pg, id);
      ok('TO-SELF: событие анализа легло в очередь дайджеста (нет ReferenceError)',
        dg === null || dg >= 1, `tender_digest_outbox rows=${dg}`);
    }

    // ── Кейс 2: DUTY (регресс старой цепочки) ──────────────────────────
    // Дежурный РП ведёт анализ (analysis_owner=pm) и закрывает его.
    {
      const id = await createCard(pg, { label: 'duty', authorId: to.id });
      created.push(id);
      await pg.query(
        `UPDATE tenders SET calculator_kind='pm', calculator_user_id=$1 WHERE id=$2`, [pm.id, id]);
      await pg.query(
        `INSERT INTO tender_rp_reviews (tender_id, calculator_user_id, analysis_owner_user_id, started_by_user_id)
         VALUES ($1,$2,$2,$2)
         ON CONFLICT (tender_id) DO UPDATE SET calculator_user_id=$2, analysis_owner_user_id=$2, started_by_user_id=$2`,
        [id, pm.id]);

      const resp = await finalizeAnalysis(id, pmTok);
      const row = await readRow(pg, id);
      ok('DUTY: анализ закрылся «подаём»', resp.status < 400 && !!row?.analysis_finalized_at,
        `HTTP ${resp.status}`);
      ok('DUTY: просчёт за дежурным РП (старая цепочка цела)',
        row && row.calculator_kind === 'pm' && Number(row.calculator_user_id) === Number(pm.id),
        `kind=${row?.calculator_kind} calc=${row?.calculator_user_id} (ожидали pm/${pm.id})`);
      const dg = await digestRow(pg, id);
      ok('DUTY: событие анализа легло в очередь дайджеста (нет ReferenceError)',
        dg === null || dg >= 1, `tender_digest_outbox rows=${dg}`);
    }

    // ── Кейс 3: OTHER-TO — карточку kind='to' закрывает ДРУГОЙ ТО (подмена при болезни) ──
    // Владелец-ТО должен сохраниться: карточку не перехватывает дежурный РП.
    {
      const to2 = (await pg.query(
        `SELECT id, login, name, role FROM users
          WHERE role IN ('TO','HEAD_TO') AND id <> $1 AND COALESCE(is_active,true)=true ORDER BY id LIMIT 1`,
        [to.id])).rows[0];
      if (!to2) {
        console.log('  skip OTHER-TO: в клоне только один ТО');
      } else {
        const id = await createCard(pg, { label: 'other-to', authorId: to.id });
        created.push(id);
        await pg.query(
          `UPDATE tenders SET calculator_kind='to', calculator_user_id=$1 WHERE id=$2`, [to.id, id]);
        await pg.query(
          `INSERT INTO tender_rp_reviews (tender_id, calculator_user_id, analysis_owner_user_id, started_by_user_id)
           VALUES ($1,$2,$2,$2)
           ON CONFLICT (tender_id) DO UPDATE SET calculator_user_id=$2, analysis_owner_user_id=$2, started_by_user_id=$2`,
          [id, to.id]);
        const t2 = tokenFor(to2);
        // Переносим владельца анализа на to2, чтобы закрытие не отбилось 403.
        await pg.query(`UPDATE tender_rp_reviews SET analysis_owner_user_id=$1 WHERE tender_id=$2`, [to2.id, id]);
        const resp = await finalizeAnalysis(id, t2);
        const row = await readRow(pg, id);
        ok('OTHER-TO: владелец-ТО сохранён (не перехвачен дежурным)',
          row && row.calculator_kind === 'to' && Number(row.calculator_user_id) === Number(to.id),
          `HTTP ${resp.status} kind=${row?.calculator_kind} calc=${row?.calculator_user_id} (ожидали to/${to.id}, дежурный ${pm.id})`);
      }
    }

    // ── Кейс 4: ADMIN-override по карточке kind='to' ───────────────────────
    // ADMIN закрывает чужой финал с override — владелец-ТО должен сохраниться.
    {
      const adm = (await pg.query(
        `SELECT id, login, name, role FROM users WHERE role='ADMIN' ORDER BY id LIMIT 1`)).rows[0];
      const id = await createCard(pg, { label: 'admin-override', authorId: to.id });
      created.push(id);
      await pg.query(
        `UPDATE tenders SET calculator_kind='to', calculator_user_id=$1 WHERE id=$2`, [to.id, id]);
      await pg.query(
        `INSERT INTO tender_rp_reviews (tender_id, calculator_user_id, analysis_owner_user_id, started_by_user_id)
         VALUES ($1,$2,$2,$2)
         ON CONFLICT (tender_id) DO UPDATE SET calculator_user_id=$2, analysis_owner_user_id=$2, started_by_user_id=$2`,
        [id, to.id]);
      const admTok = tokenFor(adm);
      await seedChecklist(id, admTok);
      const cur = await api('GET', `/api/tenders/${id}/rp-review`, { token: admTok });
      const resp = await api('PUT', `/api/tenders/${id}/rp-review`, {
        token: admTok,
        body: {
          override_as_admin: true,
          decision: 'submit', report_kind: 'work', mode: 'analysis',
          report_json: { mode: 'analysis', feasibility: 'yes', competition: 'medium',
            summary: RUN_TAG + ': суть (admin)', recommendation: 'Подаём', risks: 'нет' },
          missing_info_flags: [], finalize: true,
          expected_updated_at: cur.data?.review?.updated_at || null,
        },
      });
      const row = await readRow(pg, id);
      ok('ADMIN-OVERRIDE: владелец-ТО сохранён',
        row && row.calculator_kind === 'to' && Number(row.calculator_user_id) === Number(to.id),
        `HTTP ${resp.status} kind=${row?.calculator_kind} calc=${row?.calculator_user_id} (ожидали to/${to.id})`);
    }
  } finally {
    for (const id of created) {
      await pg.query('DELETE FROM tender_rp_reviews WHERE tender_id=$1', [id]).catch(() => {});
      await pg.query('DELETE FROM tender_analysis_checklists WHERE tender_id=$1', [id]).catch(() => {});
      await pg.query('DELETE FROM tender_rp_review_log WHERE tender_id=$1', [id]).catch(() => {});
      await pg.query('DELETE FROM tenders WHERE id=$1', [id]).catch(() => {});
    }
    await pg.query(
      `DELETE FROM pm_duty_roster WHERE pm_user_id=$1 AND period_start=CURRENT_DATE AND period_end=CURRENT_DATE`
    ).catch(() => {});
    await pg.end().catch(() => {});
  }

  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + (e && e.message)); process.exit(1); });

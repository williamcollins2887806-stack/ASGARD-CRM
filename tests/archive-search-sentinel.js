'use strict';
/**
 * Sentinel: поиск в реестре не теряет архивные (отменённые) тендеры.
 *
 * ── Дефект (21.11.2026, со слов пользователя) ────────────────────────────
 * «Когда тендер в статусе отмена, он уходит в архив, и поиск в активных его
 * не находит. Люди ищут тендер и не могут его найти».
 *
 * Причина: `baseWhere('registry')` в tenders-registry.js выкидывает
 * `registry_status = 'отмена'`, поэтому архивная строка невидима ни поиску,
 * ни фильтру по статусу «Отмена».
 *
 * ── Что проверяем ────────────────────────────────────────────────────────
 * 1. Ответ реестра в активных содержит `archive_search` с найденными отменёнными.
 * 2. Активная выдача не смешивается с архивом (в items нет «отмена»).
 * 3. Архив ищется БЕЗ фильтра периода — старая отмена тоже находится.
 * 4. Во вкладке `subtab=archive` та же строка есть в items.
 * 5. PATCH сбора за участие пересчитывает внутренний срок анализа.
 *
 * Запуск: node tests/archive-search-sentinel.js  (нужен клон/сервер на :3005)
 */

const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const BASE = process.env.SENTINEL_BASE || 'http://127.0.0.1:3005';
const DB = process.env.SENTINEL_DB || 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live';
const root = path.join(__dirname, '..');

const SECRET = (() => {
  const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
  const m = env.match(/^JWT_SECRET=(.+)$/m);
  return m ? m[1].trim() : 'asgard-jwt-secret-2026';
})();

let checks = 0;
let fails = 0;
function ok(name, cond, extra) {
  if (cond) { checks += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fails += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

function token(user) {
  return jwt.sign(
    { id: user.id, login: user.login, name: user.name, role: user.role, pinVerified: true },
    SECRET,
    { expiresIn: '1h' }
  );
}

async function get(p, tok) {
  const r = await fetch(BASE + p, { headers: { Authorization: 'Bearer ' + tok } });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, body: d };
}

/** Рабочий день вперёд/назад — чтобы сверить analysis_deadline без дубля логики. */
function subBusinessDays(iso, n) {
  // pg отдаёт DATE как Date-объект, а JSON — как ISO-строку: приводим оба вида.
  const s = iso instanceof Date
    ? [iso.getFullYear(), String(iso.getMonth() + 1).padStart(2, '0'), String(iso.getDate()).padStart(2, '0')].join('-')
    : String(iso).slice(0, 10);
  const [y, mo, d] = s.split('-').map(Number);
  const cur = new Date(y, mo - 1, d);
  let left = n;
  while (left > 0) {
    cur.setDate(cur.getDate() - 1);
    const day = cur.getDay();
    if (day !== 0 && day !== 6) left -= 1;
  }
  return [
    cur.getFullYear(),
    String(cur.getMonth() + 1).padStart(2, '0'),
    String(cur.getDate()).padStart(2, '0')
  ].join('-');
}

(async () => {
  const pool = new Pool({ connectionString: DB });

  const to = (await pool.query(
    "SELECT id, login, name, role FROM users WHERE role = 'TO' AND is_active = true ORDER BY id LIMIT 1")).rows[0];
  const pm = (await pool.query(
    "SELECT id, login, name, role FROM users WHERE role = 'PM' AND is_active = true ORDER BY id LIMIT 1")).rows[0];
  if (!to) {
    console.log('FATAL нет пользователя TO в клоне');
    await pool.end();
    process.exit(1);
  }
  const toTok = token(to);
  const pmTok = pm ? token(pm) : null;

  // ── Ищем архивную строку с узнаваемым заказчиком ──────────────────────
  const arch = (await pool.query(`
    SELECT id, customer_name, tender_title, docs_deadline, created_at
      FROM tenders
     WHERE registry_status = 'отмена' AND deleted_at IS NULL
       AND COALESCE(customer_name, '') <> ''
     ORDER BY created_at ASC
     LIMIT 1`)).rows[0];
  if (!arch) {
    console.log('SKIP в клоне нет отменённых тендеров — проверить нечего');
    await pool.end();
    process.exit(0);
  }
  // Уникальный фрагмент имени: кириллица уходит в query без потерь.
  const probe = String(arch.customer_name).trim().split(/\s+/).slice(0, 2).join(' ').slice(0, 24);
  const archCreatedIso = arch.created_at instanceof Date
    ? [arch.created_at.getFullYear(), String(arch.created_at.getMonth() + 1).padStart(2, '0'), String(arch.created_at.getDate()).padStart(2, '0')].join('-')
    : String(arch.created_at).slice(0, 10);
  console.log('архивная строка #' + arch.id + ' от ' + archCreatedIso + ', проба: «' + probe + '»');

  // ── 1–3: активный реестр + архивные совпадения ────────────────────────
  const act = await get('/api/tenders/registry?subtab=registry&limit=50&q=' + encodeURIComponent(probe), toTok);
  ok('активный реестр отвечает 200', act.status === 200, 'status=' + act.status);
  const as = act.body && act.body.archive_search;
  ok('в ответе есть archive_search', !!as, JSON.stringify(as || null).slice(0, 160));
  ok('архивное совпадение найдено (total > 0)', !!(as && as.total > 0), 'total=' + (as && as.total));
  ok('совпадение — та самая отменённая строка',
    !!(as && (as.items || []).some((x) => Number(x.id) === Number(arch.id))),
    JSON.stringify((as && as.items || []).map((x) => x.id)));
  const activeStatuses = (act.body.items || []).map((x) => x.registry_status || 'рассмотрение');
  ok('активная выдача не смешана с архивом', !activeStatuses.includes('отмена'),
    'статусы: ' + Array.from(new Set(activeStatuses)).join(','));

  // Период по умолчанию — текущий месяц. Отмена могла быть раньше; архивные
  // совпадения всё равно обязаны найтись (иначе «полугодовой давности нет»).
  const probeOld = archCreatedIso.slice(0, 7);
  const nowYm = new Date().toISOString().slice(0, 7);
  ok('проба старше текущего месяца (проверяем обход периода)',
    probeOld < nowYm, 'строка от ' + probeOld + ', сейчас ' + nowYm);

  // ── 4: во вкладке «Архив» строка есть в items ─────────────────────────
  const archRes = await get('/api/tenders/registry?subtab=archive&limit=200&period=all&q=' + encodeURIComponent(probe), toTok);
  ok('архив отвечает 200', archRes.status === 200, 'status=' + archRes.status);
  ok('во вкладке «Архив» строка найдена',
    (archRes.body.items || []).some((x) => Number(x.id) === Number(arch.id)),
    'items=' + (archRes.body.items || []).length);

  // ── 5: PATCH сбора за участие + пересчёт срока анализа ────────────────
  const target = (await pool.query(`
    SELECT id, docs_deadline, created_at, participation_paid, participation_fee, analysis_deadline
      FROM tenders
     WHERE registry_status = 'рассмотрение' AND deleted_at IS NULL
       AND docs_deadline IS NOT NULL
     ORDER BY id DESC LIMIT 1`)).rows[0];
  if (!target) {
    console.log('SKIP нет активной строки для проверки PATCH');
  } else {
    const patch = async (body) => {
      const r = await fetch(BASE + '/api/tenders/registry/' + target.id, {
        method: 'PATCH',
        headers: { Authorization: 'Bearer ' + toTok, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    const paid = await patch({
      field: 'participation',
      value: { participation_paid: true, participation_fee: 1500 }
    });
    ok('TO может выставить платное участие', paid.status === 200, 'status=' + paid.status);
    const fee = paid.body && paid.body.tender && paid.body.tender.participation_fee;
    ok('сумма сбора сохранена', Number(fee) === 1500, 'fee=' + fee);
    const dlPaid = paid.body && paid.body.tender && paid.body.tender.analysis_deadline;
    ok('срок анализа пересчитан как «минус 5 раб. дн.»',
      String(dlPaid).slice(0, 10) === subBusinessDays(target.docs_deadline, 5),
      'получено ' + String(dlPaid).slice(0, 10) + ', ожидалось ' + subBusinessDays(target.docs_deadline, 5));

    const free = await patch({
      field: 'participation',
      value: { participation_paid: false, participation_fee: null }
    });
    ok('снятие платного участия — 200', free.status === 200, 'status=' + free.status);
    const dlFree = free.body && free.body.tender && free.body.tender.analysis_deadline;
    ok('срок анализа пересчитан как «минус 3 раб. дн.»',
      String(dlFree).slice(0, 10) === subBusinessDays(target.docs_deadline, 3),
      'получено ' + String(dlFree).slice(0, 10) + ', ожидалось ' + subBusinessDays(target.docs_deadline, 3));
    ok('сумма сбора очищена', (free.body.tender && free.body.tender.participation_fee) == null,
      String(free.body.tender && free.body.tender.participation_fee));

    // Права: РП не должен править сбор за участие.
    if (pmTok) {
      const denied = await fetch(BASE + '/api/tenders/registry/' + target.id, {
        method: 'PATCH',
        headers: { Authorization: 'Bearer ' + pmTok, 'Content-Type': 'application/json' },
        body: JSON.stringify({ field: 'participation', value: { participation_paid: true, participation_fee: 999 } })
      });
      ok('РП получает отказ на правку сбора', denied.status === 403, 'status=' + denied.status);
    }

    // Возвращаем исходное состояние строки.
    await pool.query(
      'UPDATE tenders SET participation_paid = $2, participation_fee = $3, analysis_deadline = $4 WHERE id = $1',
      [target.id, target.participation_paid, target.participation_fee, target.analysis_deadline]
    ).catch(() => {});
  }

  await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });

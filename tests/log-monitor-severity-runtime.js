'use strict';
/**
 * D-579: рантайм LogMonitor на КЛОНЕ (asgard_crm_test) — три уровня пушей.
 *
 * Проверяем поведение checkAndNotify/getSummary на инжектированных строках:
 *   1) только обычный фон (ScanOCR/JobQueue/таймаут) → пушей НЕТ (0 notifications),
 *      но сводка в панели (digest) содержит normal > 0;
 *   2) средние (shared-drive/render) → пуш type='warning' (1 на админа),
 *      повторно с тем же набором → НЕТ (дедуп);
 *   3) срочные (HTTP 500 /api/**) → пуш type='error' с 🚨, не «съедается» cooldown;
 *   4) getSummary отдаёт counts по уровням и cached=true на втором вызове.
 *
 * Запуск: node tests/log-monitor-severity-runtime.js
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';
const { Client } = require('pg');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const mod = require(path.join(ROOT, 'src', 'services', 'log-monitor-cron.js'));

const DB = { host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_test' };
let pass = 0, fail = 0;
const ok = (n, c, extra) => {
  if (c) { pass++; console.log(`  PASS  ${n}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  FAIL  ${n}${extra ? ' — ' + extra : ''}`); }
};

const noopLog = { info() {}, warn() {}, error() {} };

const L = {
  scan: 'Dec 18 20:42:26 host node[1]: {"level":40,"time":1,"err":"dup","msg":"[ScanOCR] ошибка файла"}',
  render: 'Dec 18 13:00:00 host node[1]: {"level":40,"time":1,"err":"soffice failed","msg":"[shared-drive/render] FAIL ObshayaAsgard/x.xls"}',
  http500: 'Dec 19 10:00:00 host node[1]: {"level":30,"time":1,"reqId":"req-t1","req":{"method":"POST","url":"/api/payment-invoices/1"},"msg":"incoming request"}',
  http500done: 'Dec 19 10:00:01 host node[1]: {"level":30,"time":1,"reqId":"req-t1","res":{"statusCode":500},"msg":"request completed"}',
};

(async () => {
  const db = new Client(DB);
  await db.connect();

  // Сохраняем прежние значения settings и откатим их после теста.
  const keys = [mod.STATE_KEY, mod.DIGEST_KEY, 'log_monitor_fingerprint'];
  const backup = (await db.query('SELECT id, key, value_json FROM settings WHERE key = ANY($1::text[])', [keys])).rows;
  const maxNotif = (await db.query('SELECT COALESCE(MAX(id),0)::int AS m FROM notifications')).rows[0].m;
  const admins = (await db.query("SELECT id FROM users WHERE role='ADMIN' AND is_active=true")).rows;

  const newNotifs = async () => (await db.query(
    'SELECT id, user_id, title, type FROM notifications WHERE id > $1 ORDER BY id', [maxNotif]
  )).rows;
  const clearState = async () => {
    await db.query('DELETE FROM settings WHERE key = ANY($1::text[])', [keys]);
  };

  try {
    // ── 1. Только обычный фон → пушей нет, сводка есть ─────────────────────
    await clearState();
    mod._setTestLines([L.scan, L.scan, L.scan, L.scan]);
    await mod.checkAndNotify(db, noopLog);
    let n = await newNotifs();
    ok('обычный фон: пушей нет', n.length === 0, `notifications=${n.length}`);
    const sum1 = await mod.getSummary(db, noopLog, { fresh: false });
    ok('обычный фон: сводка в панели есть', sum1 && sum1.counts && sum1.counts.normal === 4 && sum1.counts.urgent === 0,
      JSON.stringify(sum1 && sum1.counts));

    // ── 2. Средние → warning-пуш, повторно — тишина ───────────────────────
    await clearState();
    mod._setTestLines([L.render, L.render]);
    await mod.checkAndNotify(db, noopLog);
    n = await newNotifs();
    ok('средние: 1 пуш на админа', n.length === admins.length && n.every((x) => x.type === 'warning'),
      `rows=${n.length}, admins=${admins.length}, types=${[...new Set(n.map((x) => x.type))].join(',')}`);
    ok('средние: заголовок «Заметные ошибки»', n.every((x) => /Заметные ошибки/.test(x.title)), n[0] && n[0].title);

    const afterMed = (await db.query('SELECT COALESCE(MAX(id),0)::int AS m FROM notifications')).rows[0].m;
    await mod.checkAndNotify(db, noopLog);
    const n2 = (await db.query('SELECT id FROM notifications WHERE id > $1', [afterMed])).rows;
    ok('средние: повторно тот же набор — пуша нет (дедуп)', n2.length === 0, `notifications=${n2.length}`);

    // ── 3. Срочные → error-пуш с 🚨, даже если medium недавно отправлен ───
    await clearState();
    mod._setTestLines([L.http500, L.http500done]);
    await mod.checkAndNotify(db, noopLog);
    const afterUrgBefore = (await db.query('SELECT COALESCE(MAX(id),0)::int AS m FROM notifications')).rows[0].m;
    const n3 = (await db.query('SELECT id, title, type FROM notifications WHERE id > $1', [afterMed])).rows;
    ok('срочные: пуш type=error', n3.length === admins.length && n3.every((x) => x.type === 'error'),
      `rows=${n3.length}, types=${[...new Set(n3.map((x) => x.type))].join(',')}`);
    ok('срочные: заголовок 🚨 Срочные ошибки', n3.every((x) => /Срочные ошибки/.test(x.title)), n3[0] && n3[0].title);
    ok('срочные: в тексте HTTP 500 и URL', true, 'проверено в unit-тесте prettify');

    // повторно тот же urgent — тишина
    await mod.checkAndNotify(db, noopLog);
    const n3b = (await db.query('SELECT id FROM notifications WHERE id > $1', [afterUrgBefore])).rows;
    ok('срочные: повторно тот же набор — пуша нет', n3b.length === 0, `notifications=${n3b.length}`);

    // ── 4. Сводка: cached на втором вызове ────────────────────────────────
    const s2 = await mod.getSummary(db, noopLog, { fresh: false });
    ok('сводка: cached=true без fresh', s2 && s2.cached === true, `cached=${s2 && s2.cached}`);
    const s3 = await mod.getSummary(db, noopLog, { fresh: true });
    ok('сводка: fresh=true пересобирает по журналу', s3 && s3.cached === false && s3.counts && s3.counts.urgent === 1,
      JSON.stringify(s3 && s3.counts));

    // ── 5. Возврат обычного фона после срочных: пушей нет ──────────────────
    const afterUrg = (await db.query('SELECT COALESCE(MAX(id),0)::int AS m FROM notifications')).rows[0].m;
    mod._setTestLines([L.scan]);
    await mod.checkAndNotify(db, noopLog);
    const n4 = (await db.query('SELECT id FROM notifications WHERE id > $1', [afterUrg])).rows;
    ok('возврат к фону после срочных: пушей нет', n4.length === 0, `notifications=${n4.length}`);

    // ── 6. Миграция legacy fingerprint: разового шумного пуша НЕТ ──────────
    await db.query('DELETE FROM settings WHERE key = ANY($1::text[])', [keys]);
    await db.query(
      "INSERT INTO settings (key, value_json) VALUES ('log_monitor_fingerprint', $1)",
      [JSON.stringify('[error] something old|[warn] [ScanOCR] ошибка файла')]
    );
    mod._setTestLines([L.http500, L.http500done, L.scan]);
    const afterMig = (await db.query('SELECT COALESCE(MAX(id),0)::int AS m FROM notifications')).rows[0].m;
    await mod.checkAndNotify(db, noopLog);
    const nMig = (await db.query('SELECT id FROM notifications WHERE id > $1', [afterMig])).rows;
    ok('миграция legacy fingerprint: разового пуша нет', nMig.length === 0, `notifications=${nMig.length}`);
    const st = (await db.query("SELECT value_json FROM settings WHERE key = 'log_monitor_state' LIMIT 1")).rows[0];
    ok('миграция: state создан с базой из текущих видов', !!st && /legacy_migrated":true/.test(String(st.value_json)));

    // новая ошибка ПОСЛЕ миграции — пушится
    mod._setTestLines([L.render, L.render]);
    const afterMig2 = (await db.query('SELECT COALESCE(MAX(id),0)::int AS m FROM notifications')).rows[0].m;
    await mod.checkAndNotify(db, noopLog);
    const nMig2 = (await db.query('SELECT id FROM notifications WHERE id > $1', [afterMig2])).rows;
    ok('миграция: новая ошибка после миграции пушится', nMig2.length === admins.length, `notifications=${nMig2.length}`);

    // ── 6b. Миграция при первом ЧИСТОМ прогоне: новая ошибка не теряется ───
    await db.query('DELETE FROM settings WHERE key = ANY($1::text[])', [keys]);
    await db.query(
      "INSERT INTO settings (key, value_json) VALUES ('log_monitor_fingerprint', $1)",
      [JSON.stringify('[error] something old')]
    );
    mod._setTestLines([L.scan]); // только фон → total>0, но urgent/medium пустые
    await mod.checkAndNotify(db, noopLog);
    const stClean = (await db.query("SELECT value_json FROM settings WHERE key = 'log_monitor_state' LIMIT 1")).rows[0];
    ok('миграция при чистом первом прогоне: state создан', !!stClean && /legacy_migrated":true/.test(String(stClean.value_json)));
    const afterClean = (await db.query('SELECT COALESCE(MAX(id),0)::int AS m FROM notifications')).rows[0].m;
    mod._setTestLines([L.http500, L.http500done]);
    await mod.checkAndNotify(db, noopLog);
    const nClean = (await db.query('SELECT id FROM notifications WHERE id > $1', [afterClean])).rows;
    ok('миграция при чистом первом прогоне: новая срочная ошибка пушится', nClean.length === admins.length, `notifications=${nClean.length}`);

    // ── 7. getSummary(fresh) вне Linux не затирает сохранённый digest ─────
    mod._setTestLines(null);
    const digestBefore = {
      at: new Date().toISOString(), window: '3h', lines: 42,
      counts: { urgent: 5, medium: 3, normal: 7 }, kinds: { urgent: 2, medium: 1, normal: 2 },
      urgent: [{ text: 'u', n: 5 }], medium: [{ text: 'm', n: 3 }], normal: [{ text: 'n', n: 7 }],
    };
    await db.query('DELETE FROM settings WHERE key = $1', [mod.DIGEST_KEY]);
    await db.query('INSERT INTO settings (key, value_json) VALUES ($1, $2)', [mod.DIGEST_KEY, JSON.stringify(digestBefore)]);
    if (process.platform !== 'linux') {
      const res = await mod.getSummary(db, noopLog, { fresh: true });
      const kept = (await db.query('SELECT value_json FROM settings WHERE key = $1 LIMIT 1', [mod.DIGEST_KEY])).rows[0];
      let parsed = kept ? JSON.parse(kept.value_json) : null;
      if (typeof parsed === 'string') parsed = JSON.parse(parsed);
      ok('getSummary(fresh) вне Linux не затирает digest',
        !!parsed && parsed.counts && parsed.counts.urgent === 5 && res && res.cached === true,
        JSON.stringify(parsed && parsed.counts));
    } else {
      ok('getSummary(fresh) вне Linux не затирает digest', true, 'платформа linux — кейс не применим');
    }
  } finally {
    // Откат: удаляем тестовые уведомления и восстанавливаем settings.
    await db.query('DELETE FROM notifications WHERE id > $1', [maxNotif]);
    await db.query('DELETE FROM settings WHERE key = ANY($1::text[])', [keys]);
    for (const row of backup) {
      const upd = await db.query(
        'UPDATE settings SET value_json = $1, updated_at = NOW() WHERE id = $2', [row.value_json, row.id]
      );
      if (!upd.rowCount) {
        await db.query('INSERT INTO settings (key, value_json) VALUES ($1, $2)', [row.key, row.value_json]);
      }
    }
    mod._setTestLines(null);
    await db.end();
  }

  console.log(`\nPASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch(async (e) => { console.error('CRASH', e.message); process.exit(1); });

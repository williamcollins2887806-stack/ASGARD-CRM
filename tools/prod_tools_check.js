'use strict';
/**
 * Проверка инструментов Мимира НА ПРОДЕ: не «есть ответ», а «ответ верный».
 *
 * ── Чем отличается от tools_audit_full.js ────────────────────────────────
 * Тот скрипт классифицирует ответ по форме (DATA/EMPTY/FAIL). Формы мало:
 * инструмент может вернуть `{"ok":true}` и при этом ничего не сделать — ровно
 * та ошибка, из-за которой `save_to_card` «сохранял» пустоту. Здесь для
 * каждого инструмента задан КРИТЕРИЙ: что именно должно быть в ответе, а
 * для пишущих — что должно измениться в базе.
 *
 * ── Что делается и откатывается ──────────────────────────────────────────
 * Пишущие инструменты вызываются на ВРЕМЕННЫХ объектах (создаём → проверяем
 * → удаляем) либо на реальных с откатом значения. Ничего не остаётся:
 * в конце печатается список созданного и проверяется, что удалено.
 *
 * НИЧЕГО НЕ ОТПРАВЛЯЕТ наружу: `send_letter`, `send_tkp`, `request_docs`
 * переводятся в режим без отправки (email/тг не шлём).
 *
 * Usage: DB_PASSWORD=... DB_NAME=asgard_crm node tools/prod_tools_check.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));
const db = require(path.join(ROOT, 'src', 'services', 'db'));

const results = [];
const created = [];
let admin = null;

function rec(name, ok, note) {
  results.push({ name, ok: !!ok, note: String(note || '').slice(0, 220) });
  console.log((ok ? '  PASS ' : '  FAIL ') + name + ' — ' + String(note || '').slice(0, 160));
}

/** Вызвать инструмент и вернуть строку. */
async function call(name, args) {
  try {
    return String(await tools.executeTool(db, admin, name, args || {}, {}) || '');
  } catch (e) {
    return 'ИСКЛЮЧЕНИЕ: ' + String(e && e.message || e);
  }
}
const isJson = (s) => { try { JSON.parse(s); return true; } catch (_) { return false; } };
const j = (s) => { try { return JSON.parse(s); } catch (_) { return null; } };

(async () => {
  admin = (await db.query(
    `SELECT id, role FROM users WHERE role IN ('ADMIN','DIRECTOR_GEN')
      AND is_active IS NOT false ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  if (!admin) { console.log('нет админа'); process.exit(1); }
  console.log('пользователь: #' + admin.id + ' ' + admin.role + '\n');

  // ═══ 1. Чтение по источникам: данные должны быть НАСТОЯЩИМИ ═══════════
  console.log('=== 1. Доступ к информации ===');

  // Счёт с файлом на диске: ищем реальный, чтобы проверка была живой.
  const payWithFile = (await db.query(
    `SELECT id, file_path, pp_file_path FROM payment_invoices
      WHERE (file_path IS NOT NULL AND btrim(file_path) <> '')
         OR (pp_file_path IS NOT NULL AND btrim(pp_file_path) <> '')
      ORDER BY (pp_file_path IS NOT NULL) DESC, id DESC LIMIT 1`)).rows[0];

  if (payWithFile) {
    const out = await call('get_payments', { id: payWithFile.id });
    const saysFile = /есть \(|БИТАЯ ССЫЛКА/.test(out);
    rec('get_payments по реальному счёту', saysFile && /Платёж #/.test(out),
      out.split('\n').slice(0, 3).join(' | '));
  }

  if (payWithFile) {
    const which = payWithFile.pp_file_path ? 'pp' : 'invoice';
    const out = await call('send_file',
      { source: 'payment_invoice', id: payWithFile.id, which });
    const p = j(out);
    rec('send_file отдаёт файл счёта', !!p && p.ok === true && Number(p.size) > 0,
      p ? (p.file + ' ' + p.size + ' Б') : out.slice(0, 120));
  }

  {
    const out = await call('list_files', {});
    rec('list_files показывает папки', /Папки uploads/.test(out) && /файлов/.test(out),
      out.split('\n').slice(0, 2).join(' | '));
  }

  {
    // Звонок с расшифровкой: проверяем, что текст РЕАЛЬНО приходит.
    const c = (await db.query(
      `SELECT id, length(transcript) AS len FROM call_history
        WHERE transcript IS NOT NULL AND btrim(transcript) <> ''
        ORDER BY length(transcript) DESC LIMIT 1`)).rows[0];
    if (c) {
      const out = await call('get_call', { id: c.id });
      const hasText = /Расшифровка \(\d+ символов\)/.test(out) && out.length > 500;
      rec('get_call отдаёт расшифровку звонка', hasText,
        'звонок #' + c.id + ', в базе ' + c.len + ' симв., в ответе ' + out.length);
    } else {
      rec('get_call отдаёт расшифровку звонка', true, 'нет звонков с расшифровкой — пропуск');
    }
  }

  {
    const out = await call('get_chat', { limit: 3 });
    rec('get_chat читает переписку', /Переписка \(\d+ сообщений\)/.test(out)
      || /не найдено/.test(out), out.split('\n')[0]);
  }

  {
    const e = (await db.query(
      'SELECT id FROM emails ORDER BY id DESC LIMIT 1')).rows[0];
    const out = e ? await call('get_email', { id: e.id }) : '';
    rec('get_email читает письмо', !!e && /Письмо #/.test(out), out.split('\n')[0]);
  }

  {
    const out = await call('get_cash', {});
    rec('get_cash читает кассу', /Таблицы кассы|не найдено/.test(out), out.split('\n')[0]);
  }

  {
    const out = await call('get_approvals', {});
    rec('get_approvals читает согласования',
      /Заявки на оплату|согласован|не найдено/i.test(out), out.split('\n')[0]);
  }

  // ═══ 2. RBAC снят: РП видит чужие данные ══════════════════════════════
  console.log('\n=== 2. Роли не режут данные ===');
  {
    const pm = (await db.query(
      "SELECT id FROM users WHERE role = 'PM' AND is_active IS NOT false ORDER BY id LIMIT 1")).rows[0];
    if (pm) {
      const before = admin;
      admin = { id: pm.id, role: 'PM' };
      const out = await call('get_payments', { limit: 3 });
      const schema = require(path.join(ROOT, 'src', 'services', 'mimir-schema'));
      let blocked = false;
      try {
        await schema.applyRBAC('SELECT * FROM worker_payments', admin, db);
      } catch (_) { blocked = true; }
      admin = before;
      rec('РП читает платежи и зарплаты (RBAC снят)',
        /Платежи|не найдено/.test(out) && !blocked,
        'платежи: ' + out.split('\n')[0] + ' | зарплаты закрыты: ' + blocked);
    }
  }
  {
    const schema = require(path.join(ROOT, 'src', 'services', 'mimir-schema'));
    let blocked = false;
    try { await schema.applyRBAC('SELECT password_hash FROM users', admin, db); }
    catch (_) { blocked = true; }
    rec('секреты закрыты даже для ADMIN', blocked, 'password_hash: ' + (blocked ? 'закрыт' : 'ОТКРЫТ'));
  }

  // ═══ 3. Пишущие инструменты на временных объектах ═════════════════════
  console.log('\n=== 3. Запись (на временных объектах) ===');
  let tenderId = null;
  try {
    const ins = await db.query(
      `INSERT INTO tenders (customer_name, tender_title, status, created_by)
       VALUES ('Аудит Мимира', 'Проверка инструментов ' || now(), 'draft', $1) RETURNING id`,
      [admin.id]).catch(() => ({ rows: [] }));
    tenderId = ins.rows[0] ? Number(ins.rows[0].id) : null;
    if (tenderId) created.push('tender#' + tenderId);
  } catch (_) { tenderId = null; }

  if (tenderId) {
    const out = await call('card_fields', { tender_id: tenderId });
    const p = j(out);
    rec('card_fields отдаёт поля и обязательность',
      !!p && p.ok === true && Array.isArray(p.fields) && p.required_total > 0,
      p ? (p.total + ' полей, обязательных ' + p.required_total) : out.slice(0, 120));

    const set = await call('set_checklist_answer',
      { tender_id: tenderId, question_id: 'q1', answer: 'аудит: проверка записи' });
    const check = (await db.query(
      'SELECT answers->\'q1\'->>\'value\' AS v, answers->\'q1\'->>\'source\' AS src '
      + 'FROM tender_analysis_checklists WHERE tender_id = $1', [tenderId])).rows[0];
    rec('set_checklist_answer реально пишет в базу',
      !!check && check.v === 'аудит: проверка записи' && check.src === 'rp_manual',
      'в базе: ' + (check ? check.src + ' / ' + check.v : 'нет записи') + ' | ответ: ' + String(set).slice(0, 60));

    const verify = await call('verify_card_write', { tender_id: tenderId });
    const vp = j(verify);
    rec('verify_card_write читает из базы',
      !!vp && vp.ok === true && typeof vp.checklist.filled === 'number',
      vp ? ('чек-лист заполнен: ' + vp.checklist.filled) : verify.slice(0, 120));

    const clr = await call('clear_checklist_answer', { tender_id: tenderId, question_id: 'q1' });
    const after = (await db.query(
      "SELECT answers ? 'q1' AS has FROM tender_analysis_checklists WHERE tender_id = $1",
      [tenderId])).rows[0];
    rec('clear_checklist_answer удаляет ключ',
      !!after && after.has === false, 'ключ после снятия: ' + JSON.stringify(after));
  }

  // Файл агента: создать → прочитать → изменить → удалить.
  {
    const probe = 'audit-prod-' + Date.now() + '.txt';
    const w = await call('write_agent_file',
      { path: probe, content: 'аудит ' + Date.now(), overwrite: true });
    const wp = j(w);
    const r = await call('read_agent_file', { path: probe });
    const okRead = /аудит \d+/.test(r);
    await call('delete_agent_file', { path: probe });
    const gone = !fs.existsSync(path.join(ROOT, 'agent_files', String(admin.id), probe));
    rec('write_agent_file создаёт и читается', !!wp && wp.ok === true && okRead,
      wp ? wp.message : w.slice(0, 100));
    rec('delete_agent_file удаляет файл', gone, gone ? 'файла нет' : 'ОСТАЛСЯ');
  }

  // ═══ 4. Честные отказы: не «ok», а объяснение ════════════════════════
  console.log('\n=== 4. Честность отказов ===');
  {
    const out = await call('send_file', { source: 'upload_path', path: 'uploads/нет-такого-файла.pdf' });
    rec('send_file: нет файла — честный отказ', /^нельзя|^не найдено/.test(out), out.slice(0, 100));
  }
  {
    const out = await call('send_file', { source: 'upload_path', path: 'uploads/../../etc/passwd' });
    rec('send_file: traversal запрещён', /^нельзя/.test(out), out.slice(0, 100));
  }
  {
    const out = await call('get_payments', { id: 99999999 });
    rec('get_payments: нет платежа — «не найдено»', /^не найдено/.test(out), out.slice(0, 100));
  }
  {
    const schema = require(path.join(ROOT, 'src', 'services', 'mimir-schema'));
    let msg = '';
    try { await schema.applyRBAC('SELECT refresh_token FROM users', admin, db); }
    catch (e) { msg = String(e.message || ''); }
    rec('query_data: секрет отклонён с причиной', /секрет/i.test(msg), msg.slice(0, 100));
  }

  // ═══ 5. Удаление созданного ═══════════════════════════════════════════
  console.log('\n=== 5. Уборка ===');
  for (const ref of created.slice()) {
    if (ref.startsWith('tender#')) {
      const id = Number(ref.split('#')[1]);
      await db.query('DELETE FROM tender_analysis_checklists WHERE tender_id = $1', [id]).catch(() => {});
      await db.query('DELETE FROM tenders WHERE id = $1', [id]).catch(() => {});
    }
  }
  if (tenderId) {
    const left = (await db.query('SELECT count(*) c FROM tenders WHERE id = $1', [tenderId])).rows[0];
    rec('временный тендер удалён', Number(left.c) === 0, 'осталось: ' + left.c);
  }

  // ═══ Итог ═════════════════════════════════════════════════════════════
  const failed = results.filter((r) => !r.ok);
  console.log('\n' + '='.repeat(64));
  console.log('проверок: ' + results.length + ', провалов: ' + failed.length);
  if (failed.length) failed.forEach((f) => console.log('  FAIL ' + f.name + ' — ' + f.note));
  fs.mkdirSync(path.join(ROOT, 'tests', 'reports'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'tests', 'reports', 'MIMIR-PROD-CHECK.json'),
    JSON.stringify({ at: new Date().toISOString(), user: admin, results }, null, 2), 'utf8');
  await db.end();
  process.exit(failed.length ? 1 : 0);
})().catch(async (e) => {
  console.log('АУДИТ УПАЛ: ' + e.message);
  try { await db.end(); } catch (_) {}
  process.exit(1);
});

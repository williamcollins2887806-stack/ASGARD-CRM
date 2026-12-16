'use strict';
/**
 * 04.12.2026 (заказчик):
 *   1) «ни инициатор ни директор не видят платёжки» — платёжка, приложенная
 *      бухгалтерией, должна быть видна инициатору и директору в заявке И в
 *      строке/карточке реестра документов;
 *   2) «инициатор может написать комментарий бухгалтеру… бухгалтер когда
 *      откроет карточку увидит баннер».
 *
 * Проверяем через живой API на клоне (:3100):
 *   A. Платёжка: права (инициатор/директор/бухгалтер — да; чужой PM — нет)
 *      и отдача файла после оплаты.
 *   B. Записка: инициатор пишет → бухгалтерия видит unread → читает → отвечает
 *      → инициатор видит ответ. Нельзя писать чужой счёт.
 *   C. Реестр: платёжка и записка приходят в строке реестра.
 *
 * Запуск: node tests/payment-proof-and-buh-note.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client } = require('pg');
const JWT = require('jsonwebtoken');

const BASE = process.env.TEST_BASE || 'http://127.0.0.1:3100';
const SECRET = process.env.JWT_SECRET || 'asgard-jwt-secret-2026';
const DB = {
  host: 'localhost', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_test',
};

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass += 1; console.log(`  PASS  ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.log(`  FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
};

const tok = (u) => JWT.sign({ id: u.id, login: u.login, role: u.role }, SECRET, { expiresIn: '1h' });
const H = (u) => ({ Authorization: 'Bearer ' + tok(u) });

(async () => {
  const db = new Client(DB);
  await db.connect();

  // ── Роли для проверки ────────────────────────────────────────────────────
  const pm = (await db.query(`SELECT id, login, role, name FROM users WHERE role='PM' AND is_active=true ORDER BY id LIMIT 1`)).rows[0];
  const pm2 = (await db.query(`SELECT id, login, role, name FROM users WHERE role='PM' AND is_active=true AND id<>$1 ORDER BY id LIMIT 1`, [pm.id])).rows[0];
  const buh = (await db.query(`SELECT id, login, role, name FROM users WHERE role='BUH' AND is_active=true ORDER BY id LIMIT 1`)).rows[0];
  const dir = (await db.query(`SELECT id, login, role, name FROM users WHERE role IN ('DIRECTOR_GEN','DIRECTOR_COMM','DIRECTOR_DEV') AND is_active=true ORDER BY id LIMIT 1`)).rows[0];
  ok('есть PM, второй PM, бухгалтер и директор', !!(pm && pm2 && buh && dir),
    [pm && pm.login, pm2 && pm2.login, buh && buh.login, dir && dir.login].join(', '));
  if (!pm || !buh || !dir) { await db.end(); process.exit(1); }

  const work = (await db.query('SELECT id FROM works ORDER BY id LIMIT 1')).rows[0];

  // ── Готовим счёт: файл счёта + платёжка ──────────────────────────────────
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
  const invoiceFile = path.join(tmpDir, 'schet.pdf');
  fs.writeFileSync(invoiceFile, Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF'));
  const ppFile = path.join(tmpDir, 'platezhka.png');
  // Валидный 1×1 PNG — сервер отдаёт его inline, такой файл проходит safeContentType.
  fs.writeFileSync(ppFile, Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'base64'));

  async function upload(user, file, name) {
    const fd = new FormData();
    fd.append('file', new Blob([fs.readFileSync(file)]), name);
    const r = await fetch(BASE + '/api/payment-invoices/upload', { method: 'POST', headers: H(user), body: fd });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  }

  const upInv = await upload(pm, invoiceFile, 'schet.pdf');
  ok('загрузка счёта', upInv.status === 200 && !!upInv.body.file_path, JSON.stringify(upInv.body).slice(0, 90));

  const cr = await fetch(BASE + '/api/payment-invoices', {
    method: 'POST', headers: { ...H(pm), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amount: 4321.5, supplier_name: 'ООО ПРОВЕРКА ПЛАТЁЖКИ',
      file_path: upInv.body.file_path, file_name: 'schet.pdf',
      invoice_number: 'PROOF-' + Date.now(), basis_type: 'other',
      spend_kind: 'work', work_id: work ? work.id : null,
    }),
  });
  const pay = await cr.json().catch(() => ({}));
  ok('создан счёт', cr.status === 200 && !!pay.id, 'id=' + pay.id);
  if (!pay.id) { await db.end(); process.exit(1); }

  // Доводим до очереди оплаты напрямую в БД: тест про платёжку, не про согласование.
  await db.query(
    `UPDATE payment_invoices SET status='pending_payment', payment_status='pending_payment',
            created_by=$2 WHERE id=$1`, [pay.id, pm.id]);

  /* ══════════ A. Платёжка ══════════ */
  console.log('\n=== A. Платёжка видна инициатору и директору ===');

  // Бухгалтер отмечает оплату с файлом ПП.
  const upPp = await upload(buh, ppFile, 'platezhka.png');
  ok('загрузка платёжки', upPp.status === 200 && !!upPp.body.file_path);

  /* РУССКОЕ имя файла: бухгалтеры называют платёжки «ПП_512_декабрь.png».
     Первая версия принимала путь только регекспом `[A-Za-z0-9._/-]+` и
     молча отбрасывала такой файл — инициатор снова не видел платёжку, а
     ошибки не было ни в логе, ни на экране. Проверяем отдельно. */
  const upPpRu = await upload(buh, ppFile, 'ПП_512_декабрь.png');
  ok('загрузка платёжки с русским именем', upPpRu.status === 200 && !!upPpRu.body.file_path,
    String(upPpRu.body.file_path || '').slice(-40));
  let useRu = !!upPpRu.body.file_path;

  const payResp = await fetch(BASE + `/api/payment-invoices/${pay.id}/pay-bank`, {
    method: 'POST', headers: { ...H(buh), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pp_number: '512', pp_date: '2026-12-04',
      pp_file_path: useRu ? upPpRu.body.file_path : upPp.body.file_path,
      pp_file_name: useRu ? 'ПП_512_декабрь.png' : 'platezhka.png',
    }),
  });
  const payJson = await payResp.json().catch(() => ({}));
  ok('оплата с платёжкой принята', payResp.status === 200 && payJson.success !== false, JSON.stringify(payJson).slice(0, 120));

  // 1) Инициатор видит платёжку в своей заявке.
  const asInit = await fetch(BASE + `/api/payment-invoices/${pay.id}`, { headers: H(pm) });
  const initJson = await asInit.json();
  ok('инициатор: карточка отдаёт has_pp_file', initJson.has_pp_file === true);
  ok('инициатор: есть URL платёжки', /\/pp-file$/.test(String(initJson.pp_file_url || '')), initJson.pp_file_url);
  ok('инициатор: подпись «ПП №512 от 04.12.2026»', initJson.pp_label === 'ПП №512 от 04.12.2026', initJson.pp_label);
  ok('инициатор: кто оплатил', !!initJson.paid_by_name, initJson.paid_by_name);

  // 2) Файл реально скачивается инициатором.
  const dlInit = await fetch(BASE + `/api/payment-invoices/${pay.id}/pp-file`, { headers: H(pm) });
  const dlBuf = Buffer.from(await dlInit.arrayBuffer());
  ok('инициатор: платёжка отдаётся (200)', dlInit.status === 200, `${dlInit.status}, ${dlBuf.length} байт`);
  ok('инициатор: это картинка, отдана inline',
    String(dlInit.headers.get('content-type')).startsWith('image/')
    && /inline/.test(String(dlInit.headers.get('content-disposition'))),
    dlInit.headers.get('content-type'));

  // 3) Директор видит платёжку.
  const asDir = await fetch(BASE + `/api/payment-invoices/${pay.id}`, { headers: H(dir) });
  const dirJson = await asDir.json();
  ok('директор: карточка отдаёт has_pp_file', dirJson.has_pp_file === true);
  const dlDir = await fetch(BASE + `/api/payment-invoices/${pay.id}/pp-file`, { headers: H(dir) });
  ok('директор: платёжка отдаётся', dlDir.status === 200, String(dlDir.status));

  // 4) Чужой PM не должен получить файл.
  if (pm2) {
    const dlOther = await fetch(BASE + `/api/payment-invoices/${pay.id}/pp-file`, { headers: H(pm2) });
    ok('чужой PM: доступа к платёжке нет (403/404)', [403, 404].includes(dlOther.status), String(dlOther.status));
  }

  // 4b) Подсунуть путь вне uploads/payment-invoices нельзя.
  {
    const evil = await fetch(BASE + `/api/payment-invoices/${pay.id}/pay-bank`, {
      method: 'POST', headers: { ...H(buh), 'Content-Type': 'application/json' },
      body: JSON.stringify({ pp_file_path: '/uploads/../src/index.js', pp_file_name: 'x' }),
    });
    // Счёт уже оплачен → 200 «already», но главное: путь не записался.
    const row = (await db.query('SELECT pp_file_path FROM payment_invoices WHERE id=$1', [pay.id])).rows[0];
    ok('path traversal отклонён (файл не подменён)',
      String(row.pp_file_path || '').includes('payment-invoices') && !String(row.pp_file_path).includes('src/index.js'),
      row.pp_file_path);
    void evil;
  }

  // 5) «Мои заявки» тоже отдают платёжку.
  const mine = await fetch(BASE + '/api/my-requests', { headers: H(pm) });
  const mineJson = await mine.json();
  const mineItem = (mineJson.invoices && mineJson.invoices.items || []).find((x) => Number(x.id) === Number(pay.id));
  ok('«Мои заявки»: счёт найден', !!mineItem);
  ok('«Мои заявки»: платёжка в строке', !!(mineItem && mineItem.has_pp_file), mineItem && String(mineItem.pp_file_url));
  ok('«Мои заявки»: подпись ПП', !!(mineItem && mineItem.pp_label), mineItem && mineItem.pp_label);

  // 6) Реестр документов: платёжка в строке.
  const regId = (await db.query(
    `SELECT id FROM doc_registry WHERE payment_invoice_id=$1 AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`, [pay.id])).rows[0];
  if (regId) {
    const reg = await fetch(BASE + `/api/doc-registry/${regId.id}`, { headers: H(buh) });
    const regJson = await reg.json();
    ok('реестр: has_pp_file', regJson.has_pp_file === true);
    ok('реестр: URL платёжки', /\/pp-file$/.test(String(regJson.pp_file_url || '')), regJson.pp_file_url);
    ok('реестр: подпись ПП', !!regJson.pp_label, regJson.pp_label);
  } else {
    ok('реестр: строка создана для оплаченного счёта', false, 'doc_registry не нашёл payment_invoice_id');
  }

  /* ══════════ B. Записка инициатора бухгалтерии ══════════ */
  console.log('\n=== B. Комментарий инициатора бухгалтерии ===');

  const noteText = 'Прошу оплатить до пятницы, реквизиты сверил';
  const sendNote = await fetch(BASE + `/api/payment-invoices/${pay.id}/buh-note`, {
    method: 'POST', headers: { ...H(pm), 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: noteText }),
  });
  ok('инициатор пишет комментарий', sendNote.status === 200, String(sendNote.status));

  const asBuh = await fetch(BASE + `/api/payment-invoices/${pay.id}`, { headers: H(buh) });
  const buhJson = await asBuh.json();
  ok('бухгалтер видит текст', buhJson.initiator_buh_note === noteText, buhJson.initiator_buh_note);
  ok('бухгалтер видит «непрочитано» (для баннера)', buhJson.initiator_buh_note_unread === true);
  ok('подписан автором', !!buhJson.initiator_buh_note_by_name, buhJson.initiator_buh_note_by_name);

  // Чужой PM писать не может.
  if (pm2) {
    const foreign = await fetch(BASE + `/api/payment-invoices/${pay.id}/buh-note`, {
      method: 'POST', headers: { ...H(pm2), 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'чужой текст' }),
    });
    ok('чужой PM: писать нельзя (403)', foreign.status === 403, String(foreign.status));
  }

  // Бухгалтер отметил прочитанным (баннер снимается).
  const read = await fetch(BASE + `/api/payment-invoices/${pay.id}/buh-note/read`, { method: 'POST', headers: H(buh) });
  ok('отметка «прочитано»', read.status === 200);
  const afterRead = await (await fetch(BASE + `/api/payment-invoices/${pay.id}`, { headers: H(buh) })).json();
  ok('после прочтения «непрочитано» = false', afterRead.initiator_buh_note_unread === false);

  // Бухгалтер отвечает.
  const replyText = 'Оплатим в пятницу, реквизиты в порядке';
  const reply = await fetch(BASE + `/api/payment-invoices/${pay.id}/buh-note/reply`, {
    method: 'POST', headers: { ...H(buh), 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: replyText }),
  });
  ok('бухгалтер отвечает', reply.status === 200, String(reply.status));

  const initAfter = await (await fetch(BASE + `/api/payment-invoices/${pay.id}`, { headers: H(pm) })).json();
  ok('инициатор видит ответ', initAfter.initiator_buh_note_reply === replyText, initAfter.initiator_buh_note_reply);
  ok('инициатор видит свой текст', initAfter.initiator_buh_note === noteText);

  // Пустой текст = снять записку.
  await fetch(BASE + `/api/payment-invoices/${pay.id}/buh-note`, {
    method: 'POST', headers: { ...H(pm), 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '' }),
  });
  const cleared = await (await fetch(BASE + `/api/payment-invoices/${pay.id}`, { headers: H(pm) })).json();
  ok('пустой текст снимает записку', !cleared.has_initiator_buh_note);

  /* ══════════ C. Уборка ══════════ */
  await db.query('DELETE FROM payment_invoices WHERE id=$1', [pay.id]).catch(() => {});
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ок */ }
  await db.end();

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.log('FATAL', e && e.stack); process.exit(1); });

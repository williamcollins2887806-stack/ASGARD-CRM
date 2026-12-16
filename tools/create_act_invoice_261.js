/**
 * #261: Акт самозанятой Гужва К.Ю. на 50 000 ₽ (11.11.2026).
 *
 * ПОЧЕМУ СОЗДАЁМ СЧЁТ: проверил все 8 счетов Гужвы в реестре — суммы 20 000 /
 * 40 000 ₽, последний от 30.03.2026. Счёта на 50 000 ₽ за ноябрь 2026 НЕТ
 * (проверено и по всей базе: ни одного документа на 49–51 тыс. в ноябре).
 * Значит акт — сам основание оплаты, а для учёта нужна строка в реестре.
 *
 * Владелец — Тумаева Виктория (login: office, id 3471, OFFICE_MANAGER):
 * она офис-менеджер, заполнит реквизиты и проведёт оплату.
 *
 * Создаём ШТАТНЫМ путём — через API POST /api/doc-registry, а не сырым INSERT:
 * так сработают computeAmounts, calcIncomplete, аудит и связка с контрагентом.
 *
 * Режимы: --dry-run (по умолчанию), --apply
 */
const path = require('path');
const fs = require('fs');
const { Pool } = require(path.resolve(__dirname, '..', 'node_modules', 'pg'));

const APPLY = process.argv.includes('--apply');
const BASE = 'http://127.0.0.1:3000';
const BASE_DB = 'http://127.0.0.1:' + (process.env.PORT || 3000);

const INTAKE_ID = 261;
const EMAIL_ID = 5604;
const ATTACH_ID = 1436;
const OWNER_ID = 3471; // Тумаева Виктория — OFFICE_MANAGER

const pool = new Pool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: process.env.DB_NAME || 'asgard_crm',
});

(async () => {
  console.log(`режим: ${APPLY ? 'APPLY' : 'DRY-RUN'}\n`);

  // ── Данные акта берём из parse_raw, ничего не выдумываем ────────────────
  const { rows: it } = await pool.query(
    `SELECT parse_raw FROM doc_email_intake WHERE id = $1`, [INTAKE_ID]);
  if (!it[0]) throw new Error('intake #261 не найден');
  const p = it[0].parse_raw || {};
  const line = (p.lines && p.lines[0]) || {};

  const { rows: att } = await pool.query(
    `SELECT id, filename FROM email_attachments WHERE id = $1`, [ATTACH_ID]);
  const { rows: own } = await pool.query(
    `SELECT id, login, name, role FROM users WHERE id = $1`, [OWNER_ID]);

  console.log('акт из письма 5604:');
  console.log('  контрагент:', p.counterparty_name || 'Гужва Кристина Юрьевна');
  console.log('  ИНН:', p.payee_inn || p.inn);
  console.log('  услуга:', line.name);
  console.log('  сумма:', line.sum, '₽ | НДС:', p.vat_amount || 0);
  console.log('  файл:', att[0] && att[0].filename);
  console.log('  владелец:', own[0] && `${own[0].name} (${own[0].role}, ${own[0].login})`);

  // Номер счёта неизвестен — у акта его нет. Ставим пометку, Вика уточнит.
  const payload = {
    dir: 'in',
    package_type: 'invoice',
    invoice_number: 'б/н (акт 11.11.2026)',
    invoice_date: '2026-11-11',
    counterparty_name: p.counterparty_name || 'ИП Гужва К.Ю.',
    counterparty_inn: p.payee_inn || p.inn || null,
    amount_gross: Number(line.sum || 0),
    vat_amount: Number(p.vat_amount || 0),
    amount_net: Number(line.sum || 0) - Number(p.vat_amount || 0),
    doc_owner_id: OWNER_ID,
    receive_channel: 'email',
    doc_owner_note: 'Создан из акта самозанятой Гужва К.Ю. (письмо 17.11.2026). Номер счёта уточнить.',
  };

  console.log('\nчто будет создано:', JSON.stringify(payload, null, 2));

  if (!APPLY) {
    console.log('\nDRY-RUN: ничего не изменено.');
    await pool.end();
    return;
  }

  // ── Токен: логин → PIN (без pinVerified сервер отвечает 403) ───────────
  const lr = await fetch(BASE_DB + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login: process.env.ADMIN_LOGIN || 'admin', password: process.env.ADMIN_PASS || '' }),
  });
  if (!lr.ok) { console.log('логин FAIL', lr.status, (await lr.text()).slice(0, 150)); await pool.end(); process.exit(1); }
  const loginData = await lr.json();
  let token = loginData.token || loginData.access_token;

  // SECURITY HIGH-7: без подтверждения PIN любой write-роут отвечает
  // 403 «Требуется подтверждение PIN» (проверено 22.11.2026).
  if (process.env.ADMIN_PIN) {
    const pr = await fetch(BASE_DB + '/api/auth/verify-pin', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: process.env.ADMIN_PIN }),
    });
    if (!pr.ok) { console.log('PIN FAIL', pr.status, (await pr.text()).slice(0, 150)); await pool.end(); process.exit(1); }
    const pd = await pr.json();
    token = pd.token || pd.access_token || token;
    console.log('PIN подтверждён');
  } else {
    console.log('ADMIN_PIN не задан — write-роут может ответить 403');
  }

  const res = await fetch(BASE_DB + '/api/doc-registry/', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.text();
  console.log('\nсоздание счёта:', res.status, body.slice(0, 300));
  if (!res.ok) { await pool.end(); process.exit(1); }

  const created = JSON.parse(body);
  const docId = created.id || created.row?.id;
  console.log('новый счёт id =', docId);

  // ── Прикрепляем акт в closing_json ─────────────────────────────────────
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const entry = {
      kind: 'Акт',
      file: att[0].filename,
      attachment_id: ATTACH_ID,
      email_id: EMAIL_ID,
      invoice_number: null,
      amount: Number(line.sum || 0),
      vat_amount: Number(p.vat_amount || 0),
      received_at: '2026-11-11',
      source: 'manual_link',
    };
    await client.query(
      `UPDATE doc_registry SET closing_json = $2::jsonb, sf_received_at = CURRENT_DATE, updated_at = NOW()
        WHERE id = $1`, [docId, JSON.stringify([entry])]);

    await client.query(
      `UPDATE doc_email_intake SET status='linked', doc_id=$2, error=NULL, updated_at=NOW() WHERE id=$1`,
      [INTAKE_ID, docId]);

    await client.query('COMMIT');

    // проверка после коммита
    const chk = await pool.query(
      `SELECT id, invoice_number, amount_gross, doc_owner_id, closing_json, sf_received_at
         FROM doc_registry WHERE id = $1`, [docId]);
    const r = chk.rows[0];
    console.log('\nПОСЛЕ КОММИТА:');
    console.log('  счёт:', r.invoice_number, '| сумма:', r.amount_gross, '| владелец:', r.doc_owner_id);
    console.log('  файлов:', Array.isArray(r.closing_json) ? r.closing_json.length : 0,
      '| АП:', r.sf_received_at);

    if (!r || !Array.isArray(r.closing_json) || !r.closing_json.length) {
      throw new Error('акт не прикрепился');
    }
    console.log('\nИТОГ: OK — счёт создан под Тумаевой, акт прикреплён');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.log('FAIL:', e.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
})();

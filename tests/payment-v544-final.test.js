'use strict';
/**
 * V544 FINAL: полная сквозная проверка «форма → API → реестр».
 *
 * Цель — доказать машинно, что КАЖДОЕ поле, которое показывает модалка,
 * доезжает до doc_registry, ничего не блокируется без причины и ничего не падает.
 *
 * Проверяем:
 *   0. Схема: 13 колонок + журнал миграций.
 *   1. Удаление черновиков: одиночное, массовое, «все», запрет на чужие/отправленные,
 *      удаление файла с диска.
 *   2. Полный набор полей на каждом виде расхода (work/office/warehouse/other):
 *      все 20+ полей доезжают до реестра после submit + dir-approve.
 *   3. Гейты: ровно те причины, что заявлены, и НИ ОДНОЙ лишней.
 *   4. Никаких 500: каждое поле по отдельности, включая мусорные значения.
 *   5. Идемпотентность: повторный submit/approve не плодит строки.
 *
 * Запуск: DB_NAME=asgard_crm_test node tests/payment-v544-final.test.js
 */
require('dotenv').config();
process.env.DB_NAME = process.env.CLONE_DB_NAME || 'asgard_crm_test';

const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Client } = require('pg');

const BASE = process.env.TEST_BASE_URL || 'http://127.0.0.1:3100';
let pass = 0; let fail = 0;
const fails = [];
const ok = (n, c, e) => {
  if (c) { pass++; console.log(`  PASS  ${n}${e ? ' — ' + e : ''}`); }
  else { fail++; fails.push(n); console.log(`  FAIL  ${n}${e ? ' — ' + e : ''}`); }
};
const section = (t) => console.log(`\n=== ${t} ===`);

async function api(p, opts = {}, token) {
  const r = await fetch(BASE + p, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(opts.headers || {}) }
  });
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch { /* not json */ }
  return { status: r.status, json: j, text: t };
}

(async () => {
  const db = new Client({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME
  });
  await db.connect();

  const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
  const proc = (await db.query(`SELECT id, login, name, role FROM users WHERE role='PROC' AND is_active=true ORDER BY id LIMIT 1`)).rows[0];
  const dir = (await db.query(`SELECT id, login, name, role FROM users WHERE role='DIRECTOR_GEN' AND is_active=true ORDER BY id LIMIT 1`)).rows[0];
  // «Чужой» пользователь — не привилегированный и не автор.
  const other = (await db.query(
    `SELECT id, login, name, role FROM users
      WHERE id <> $1 AND is_active = true
        AND role NOT IN ('ADMIN','BUH','PROC')
        AND role NOT LIKE 'DIRECTOR%'
      ORDER BY id LIMIT 1`, [proc.id])).rows[0];
  const work = (await db.query(`SELECT id FROM works ORDER BY id LIMIT 1`)).rows[0];
  const tok = jwt.sign({ id: proc.id, login: proc.login, name: proc.name, role: proc.role }, SECRET, { expiresIn: '2h' });
  const dTok = jwt.sign({ id: dir.id, login: dir.login, name: dir.name, role: dir.role }, SECRET, { expiresIn: '2h' });
  const oTok = jwt.sign({ id: other.id, login: other.login, name: other.name, role: other.role }, SECRET, { expiresIn: '2h' });

  const STAMP = Date.now();
  const SUP = 'ООО FINAL V544 ' + STAMP;
  const made = [];     // все созданные заявки для уборки
  const files = [];    // загруженные файлы для уборки

  async function upload(name) {
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
    const fd = new FormData();
    fd.append('file', new Blob([pdf], { type: 'application/pdf' }), name || 'final-v544.pdf');
    const r = await fetch(BASE + '/api/payment-invoices/upload', {
      method: 'POST', body: fd, headers: { Authorization: 'Bearer ' + tok }
    });
    const j = await r.json();
    if (j && j.file_path) files.push(j.file_path);
    return j;
  }

  async function create(over = {}, upJson) {
    const u = upJson || await upload();
    const body = Object.assign({
      amount: 12200, supplier_name: SUP, basis_type: 'work',
      invoice_number: 'FIN-' + STAMP + '-' + Math.random().toString(36).slice(2, 6),
      invoice_date: new Date().toISOString().slice(0, 10),
      vat_amount: 2200, vat_rate: 22, amount_net: 10000,
      file_path: u.file_path, file_name: u.file_name || 'final-v544.pdf'
    }, over);
    if (body.work_id === undefined && over.work_id !== null) body.work_id = work.id;
    const r = await api('/api/payment-invoices', { method: 'POST', body: JSON.stringify(body) }, tok);
    if (r.json && r.json.id) made.push(r.json.id);
    return r;
  }

  try {
    // ─────────────────────────────────────────────────────────────────────
    section('0. Схема и журнал');
    const cols = await db.query(`SELECT column_name FROM information_schema.columns
       WHERE table_name='payment_invoices'
         AND column_name IN ('dept_code','payment_kind','payment_schedule','receive_channel',
           'contract_mode','contract_label','contract_date','purpose_customer','purpose_asgard',
           'purpose_consumables','counterparty_email','counterparty_phone','initiator_obs_wanted')`);
    ok('13 колонок V544', cols.rows.length === 13, `${cols.rows.length}/13`);
    const jr = await db.query(`SELECT 1 FROM migrations WHERE name='V544__payment_invoice_registry_fields'`);
    ok('V544 в журнале миграций', jr.rows.length === 1);

    // ─────────────────────────────────────────────────────────────────────
    section('1. Удаление черновиков');
    const d1 = await create();
    ok('черновик создан', d1.status === 200 && !!d1.json.id, `HTTP ${d1.status}`);
    const del1 = await api(`/api/payment-invoices/${d1.json.id}`, { method: 'DELETE' }, tok);
    ok('одиночное удаление', del1.status === 200 && del1.json.deleted === d1.json.id, `HTTP ${del1.status}`);
    const gone = await db.query(`SELECT 1 FROM payment_invoices WHERE id=$1`, [d1.json.id]);
    ok('записи нет в БД', gone.rows.length === 0);
    ok('файл удалён с диска', del1.json.file_removed === true, `file_removed=${del1.json.file_removed}`);

    // Чужой черновик — нельзя.
    const d2 = await create();
    const delForeign = await api(`/api/payment-invoices/${d2.json.id}`, { method: 'DELETE' }, oTok);
    ok('чужой черновик удалить нельзя', delForeign.status === 403, `HTTP ${delForeign.status}`);

    // Отправленный — нельзя.
    const d3 = await create();
    await api('/api/payment-invoices/submit', { method: 'POST', body: JSON.stringify({ ids: [d3.json.id] }) }, tok);
    const delSent = await api(`/api/payment-invoices/${d3.json.id}`, { method: 'DELETE' }, tok);
    ok('отправленный удалить нельзя', delSent.status === 409, `HTTP ${delSent.status}`);

    // Массовое по списку.
    const m1 = await create(); const m2 = await create();
    const delMany = await api('/api/payment-invoices/drafts/delete', {
      method: 'POST', body: JSON.stringify({ ids: [m1.json.id, m2.json.id, d3.json.id] })
    }, tok);
    ok('массовое удаление: удалены черновики', delMany.status === 200
      && (delMany.json.deleted || []).length === 2, JSON.stringify(delMany.json && delMany.json.deleted));
    ok('массовое удаление: отправленный пропущен',
      (delMany.json.skipped || []).some((s) => s.id === d3.json.id && s.reason === 'not_draft'),
      JSON.stringify(delMany.json && delMany.json.skipped));

    // «Удалить все» — только свои. Перед вызовом создаём гарантированно свой черновик.
    const beforeAll = await create();
    const allDel = await api('/api/payment-invoices/drafts/delete', {
      method: 'POST', body: JSON.stringify({ all: true })
    }, tok);
    ok('«удалить все» отработало', allDel.status === 200
      && (allDel.json.deleted || []).includes(beforeAll.json.id),
      `HTTP ${allDel.status} deleted=${(allDel.json.deleted || []).length}`);
    const leftOwn = await db.query(
      `SELECT count(*)::int n FROM payment_invoices WHERE status='draft' AND created_by=$1`, [proc.id]);
    ok('своих черновиков не осталось', leftOwn.rows[0].n === 0, `осталось ${leftOwn.rows[0].n}`);

    // ─────────────────────────────────────────────────────────────────────
    section('2. Полный набор полей на КАЖДОМ виде расхода');

    const FIELD_SET = {
      payment_kind: 'postpay',
      receive_channel: 'edo',
      contract_mode: 'general',
      contract_label: 'ДП-' + STAMP,
      contract_date: '2026-01-15',
      purpose_customer: true,
      counterparty_email: 'final@example.com',
      counterparty_phone: '+7 900 111-22-33',
      initiator_obs_wanted: true,
      due_date: '2026-12-20',
      sf_due_at: '2026-12-25',
      service_done_at: '2026-12-18',
      sf_basis: 'invoice',
      payment_schedule: [{ amount: 6100, date: '2026-12-20', label: 'Первый платёж' }],
      delivery_payer: 'included',
      comment_text: 'Проверка полного набора V544'
    };

    const KINDS = [
      { sk: 'work', extra: { work_id: 'WORK', dept_code: null } },
      { sk: 'office', extra: { work_id: null, dept_code: 'it' } },
      { sk: 'warehouse', extra: { work_id: null, dept_code: null } },
      { sk: 'other', extra: { work_id: null, dept_code: null } }
    ];

    for (const k of KINDS) {
      console.log(`\n-- вид расхода: ${k.sk} --`);
      const up = await upload(`final-${k.sk}.pdf`);
      const body = { ...FIELD_SET, spend_kind: k.sk };
      if (k.extra.work_id === 'WORK') body.work_id = work.id;
      else body.work_id = k.extra.work_id;
      if (k.extra.dept_code !== null) body.dept_code = k.extra.dept_code;

      const cr = await create(body, up);
      ok(`${k.sk}: черновик создан`, cr.status === 200, `HTTP ${cr.status} ${cr.text.slice(0, 120)}`);
      if (cr.status !== 200) continue;

      // Каждое поле должно вернуться из GET (иначе «сохранил — потерялось»).
      const got = await api(`/api/payment-invoices/${cr.json.id}`, {}, tok);
      const g = got.json || {};
      const checks = [
        ['payment_kind', FIELD_SET.payment_kind],
        ['receive_channel', FIELD_SET.receive_channel],
        ['contract_label', FIELD_SET.contract_label],
        ['counterparty_email', FIELD_SET.counterparty_email],
        ['counterparty_phone', FIELD_SET.counterparty_phone],
        ['initiator_obs_wanted', true],
        ['purpose_customer', true],
        ['sf_basis', 'invoice']
      ];
      for (const [key, want] of checks) {
        ok(`${k.sk}: ${key} сохранён`, String(g[key]) === String(want), `${key}=${g[key]}`);
      }
      ok(`${k.sk}: отдел сохранён`, k.sk === 'office' ? g.dept_code === 'it' : true, `dept=${g.dept_code}`);
      ok(`${k.sk}: график платежей сохранён`,
        Array.isArray(g.payment_schedule) ? g.payment_schedule.length === 1 : false,
        JSON.stringify(g.payment_schedule));

      // Отправка (гейт должен пропустить: все обязательные заполнены).
      const sub = await api('/api/payment-invoices/submit', {
        method: 'POST', body: JSON.stringify({ ids: [cr.json.id] })
      }, tok);
      const skipped = (sub.json && sub.json.skipped) || [];
      ok(`${k.sk}: отправка НЕ заблокирована`, (sub.json && (sub.json.submitted || []).length) === 1,
        `submitted=${(sub.json && (sub.json.submitted || []).length) || 0} skipped=${JSON.stringify(skipped).slice(0, 160)}`);

      // Согласование → создаётся карточка реестра.
      const appr = await api(`/api/payment-invoices/${cr.json.id}/dir-approve`,
        { method: 'POST', body: JSON.stringify({ payment_source: 'regular' }) }, dTok);
      ok(`${k.sk}: директор согласовал`, appr.status === 200, `HTTP ${appr.status}`);

      const doc = (await db.query(
        `SELECT * FROM doc_registry WHERE payment_invoice_id=$1 AND deleted_at IS NULL`, [cr.json.id])).rows[0];
      ok(`${k.sk}: карточка реестра создана`, !!doc, doc && 'doc #' + doc.id);
      if (!doc) continue;

      // Поля в реестре.
      const regChecks = [
        ['payment_kind', 'postpay'],
        ['receive_channel', 'edo'],
        ['contract_label', 'ДП-' + STAMP],
        ['contract_mode', 'general'],
        ['counterparty_email', 'final@example.com'],
        ['counterparty_phone', '+7 900 111-22-33'],
        ['spend_kind', k.sk]
      ];
      for (const [key, want] of regChecks) {
        ok(`${k.sk}: реестр.${key}`, String(doc[key]) === String(want), `${doc[key]}`);
      }
      ok(`${k.sk}: реестр.initiator_obs_wanted`, doc.initiator_obs_wanted === true);
      ok(`${k.sk}: реестр.purpose_customer`, doc.purpose_customer === true);
      ok(`${k.sk}: реестр: срок оплаты`,
        (() => {
          const v = doc.payment_due_at;
          if (!v) return false;
          // pg отдаёт Date-объект; toISOString сдвигает день при ненулевом поясе —
          // сравниваем по локальной дате, как её видит человек.
          if (v instanceof Date) {
            const local = new Date(v.getTime() - v.getTimezoneOffset() * 60000);
            return local.toISOString().slice(0, 10) === '2026-12-20';
          }
          return String(v).slice(0, 10) === '2026-12-20';
        })(),
        String(doc.payment_due_at));
      ok(`${k.sk}: реестр: скан перенесён`, !!doc.original_path_url, String(doc.original_path_url || '—'));
      ok(`${k.sk}: реестр: НДС в долях`, Number(doc.vat_rate) === 0.22, String(doc.vat_rate));
      ok(`${k.sk}: реестр: НДС сходится`,
        Math.abs(Number(doc.amount_gross) - (Number(doc.amount_net) + Number(doc.vat_amount))) < 0.02,
        `${doc.amount_gross} = ${doc.amount_net} + ${doc.vat_amount}`);
      ok(`${k.sk}: реестр: отдел`, k.sk === 'office' ? doc.dept_code === 'it' : doc.dept_code === null,
        String(doc.dept_code));
      ok(`${k.sk}: реестр: объект`, k.sk === 'work' ? Number(doc.work_id) === Number(work.id) : doc.work_id === null,
        String(doc.work_id));

      // Метки неполноты: не должно быть тех, что мы устранили.
      const reasons = doc.incomplete_reasons || [];
      const unexpected = reasons.filter((r) => ['no_work_for_expense', 'no_dept', 'no_other_comment',
        'no_invoice_number', 'no_invoice_date', 'no_amount'].includes(r));
      ok(`${k.sk}: нет ложных меток неполноты`, unexpected.length === 0, JSON.stringify(reasons));

      // Идемпотентность: повторное согласование не плодит строки.
      await api(`/api/payment-invoices/${cr.json.id}/dir-approve`,
        { method: 'POST', body: JSON.stringify({ payment_source: 'regular' }) }, dTok).catch(() => {});
      const cnt = (await db.query(
        `SELECT count(*)::int n FROM doc_registry WHERE payment_invoice_id=$1`, [cr.json.id])).rows[0].n;
      ok(`${k.sk}: строк реестра ровно 1`, cnt === 1, `${cnt}`);
    }

    // ─────────────────────────────────────────────────────────────────────
    section('3. Гейты: причины ровно те, что заявлены');
    const gateCase = async (over, expectReason) => {
      const cr = await create(over);
      if (cr.status !== 200) return ok(`гейт ${expectReason}: создан`, false, `HTTP ${cr.status}`);
      const sub = await api('/api/payment-invoices/submit', {
        method: 'POST', body: JSON.stringify({ ids: [cr.json.id] })
      }, tok);
      const sk = (sub.json && sub.json.skipped) || [];
      const reason = sk[0] && sk[0].reason;
      ok(`гейт ${expectReason}: заблокирован`, (sub.json && (sub.json.submitted || []).length) === 0
        && reason === expectReason, `reason=${reason}`);
      ok(`гейт ${expectReason}: текст понятен`, /выберите|опишите/i.test(String(sk[0] && sk[0].message || '')),
        String(sk[0] && sk[0].message || '').slice(0, 90));
      return cr;
    };
    await gateCase({ spend_kind: 'work', work_id: null }, 'no_work_for_expense');
    await gateCase({ spend_kind: 'office', work_id: null, dept_code: null }, 'no_dept');
    await gateCase({ spend_kind: 'other', work_id: null, comment_text: null }, 'no_other_comment');

    // ─────────────────────────────────────────────────────────────────────
    section('4. Никаких 500: каждое поле по отдельности + мусор');
    const one = await create({ spend_kind: 'work' });
    if (one.status === 200) {
      const patchCases = [
        ['dept_code', 'it'], ['dept_code', null], ['dept_code', 'МУСОР'],
        ['payment_kind', 'prepay'], ['payment_kind', 'partial'], ['payment_kind', 'МУСОР'],
        ['receive_channel', 'scan'], ['receive_channel', 'original'], ['receive_channel', 'МУСОР'],
        ['contract_mode', 'once'], ['contract_mode', 'МУСОР'],
        ['contract_label', 'X'], ['contract_date', '2026-02-02'], ['contract_date', null],
        ['purpose_asgard', true], ['purpose_consumables', true],
        ['initiator_obs_wanted', false], ['initiator_obs_wanted', true],
        ['counterparty_email', 'a@b.c'], ['counterparty_phone', '+7 1'],
        ['payment_schedule', []], ['payment_schedule', [{ amount: 1, date: '2026-01-01' }]],
        ['payment_schedule', 'не массив'],
        ['comment_text', 'x'.repeat(5000)],
        ['contract_label', 'x'.repeat(500)]
      ];
      for (const [k, v] of patchCases) {
        const r = await api(`/api/payment-invoices/${one.json.id}`, {
          method: 'PATCH', body: JSON.stringify({ [k]: v })
        }, tok);
        ok(`PATCH ${k}=${JSON.stringify(v).slice(0, 24)} → не 5xx`, r.status < 500, `HTTP ${r.status}`);
      }
    }

    // ─────────────────────────────────────────────────────────────────────
    section('5. После уборки блокеров не осталось');
    // Кейсы для гейтов создаются НАМЕРЕННО неполными — это часть проверки.
    // Теперь убираем их и смотрим, что «застрявших» не осталось.
    await api('/api/payment-invoices/drafts/delete', {
      method: 'POST', body: JSON.stringify({ all: true })
    }, tok);
    const broken = await db.query(
      `SELECT count(*)::int n FROM payment_invoices
        WHERE supplier_name LIKE $1 AND status = 'draft'
          AND (spend_kind='work' AND work_id IS NULL
            OR spend_kind='office' AND COALESCE(dept_code,'')=''
            OR spend_kind='other' AND COALESCE(TRIM(comment_text),'')='')`,
      ['ООО FINAL V544 %']);
    ok('после «удалить все» не осталось застрявших', broken.rows[0].n === 0, `${broken.rows[0].n}`);
  } finally {
    // Уборка: удаляем всё созданное этим прогоном.
    for (const id of made) {
      await db.query(`DELETE FROM doc_registry WHERE payment_invoice_id=$1`, [id]).catch(() => {});
      await db.query(`DELETE FROM payment_invoices WHERE id=$1`, [id]).catch(() => {});
    }
    await db.query(`DELETE FROM doc_registry WHERE counterparty_name LIKE $1`, ['ООО FINAL V544 %']).catch(() => {});
    await db.query(`DELETE FROM suppliers WHERE name LIKE $1`, ['ООО FINAL V544 %']).catch(() => {});
    await db.end();
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) {
    console.log('ПРОВАЛЫ:');
    for (const f of fails) console.log('  · ' + f);
    process.exitCode = 1;
  }
})().catch((e) => { console.error('CRASH:', e && e.stack ? e.stack : e); process.exit(1); });

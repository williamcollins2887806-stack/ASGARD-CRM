#!/usr/bin/env node
/**
 * Импорт Excel «График поступлений…» → contracts + acts (+ advance invoices).
 *
 *   node tools/import_inflow_schedule_xlsx.js [--file PATH] [--apply] [--db asgard_crm]
 *   --clean-imp   удалить только act_number LIKE 'IMP-%' (мусор старого импорта)
 *
 * Без --apply — dry-run + отчёт tests/reports/INFLOW-XLSX-IMPORT.json
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const FILE = (() => {
  const i = process.argv.indexOf('--file');
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return path.join(
    process.env.USERPROFILE || process.env.HOME || '',
    'Downloads',
    'График поступлений денежных средств от контрагентов.xlsx'
  );
})();
const APPLY = process.argv.includes('--apply');
const CLEAN_IMP = process.argv.includes('--clean-imp');
const DB_NAME = (() => {
  const i = process.argv.indexOf('--db');
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return process.env.PGDATABASE || 'asgard_crm_test';
})();

const VAT = 1.22;

function excelSerialToIso(serial) {
  const n = Number(serial);
  if (!Number.isFinite(n) || n < 30000 || n > 60000) return null;
  const ms = (n - 25569) * 86400 * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function parseLooseDate(v) {
  if (v == null || v === '' || v === '―' || v === '-' || v === '?') return null;
  if (typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v).trim())) {
    return excelSerialToIso(v);
  }
  const s = String(v).trim();
  const m = s.match(/(\d{1,2})[./](\d{1,2})[./](\d{2,4})/);
  if (m) {
    let y = Number(m[3]);
    if (y < 100) y += 2000;
    return `${y}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  }
  return null;
}

function parseAmount(v) {
  if (v == null || v === '' || v === '?' || v === '―') return null;
  const n = Number(String(v).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function looksLikeOrg(v) {
  const s = String(v || '').trim();
  if (!s) return false;
  if (/^\d+([.,]\d+)?$/.test(s)) return false;
  if (/^\d{5}$/.test(s)) return false;
  return /[A-Za-zА-Яа-яЁё]/.test(s);
}

function extractActNo(comment) {
  const s = String(comment || '');
  const m = s.match(/Акт\s*№?\s*([0-9/]+)/i)
    || s.match(/УПД\s*№?\s*([0-9/]+)/i)
    || s.match(/Акт\s+([0-9]{6}\/[0-9]+)/i);
  return m ? m[1].replace(/\s/g, '') : null;
}

function dateFromActNo(actNo) {
  // 260717/01 → 2026-07-17
  const m = String(actNo || '').match(/^(\d{2})(\d{2})(\d{2})\//);
  if (!m) return null;
  const y = 2000 + Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function extractContractKeys(title) {
  const s = String(title || '');
  const fixed = [];
  const gnh = s.match(/ГНШ[-\s]?\d{2}\/\d+\/\d+\/Р/gi) || [];
  for (const raw of gnh) {
    const m = String(raw).replace(/\s+/g, '').match(/ГНШ-?(\d{2}\/\d+\/\d+\/Р)/i);
    if (m) fixed.push('ГНШ-' + m[1]);
  }
  let m = s.match(/Договор\s*№\s*([0-9A-Za-zА-Яа-я\-–\/]+)/i);
  if (m) fixed.push(m[1].trim());
  m = s.match(/СЧЁТ-ДОГОВОР\s*№\s*([0-9\-–\/]+)/i);
  if (m) fixed.push(m[1].trim());
  m = s.match(/ДОГОВОР\s+ПОДРЯДА\s*№\s*([0-9\-–\/А-Яа-яA-Za-z]+)/i);
  if (m) fixed.push(m[1].trim());
  m = s.match(/№\s*(Аз\d+|ДП[_\d]+|\d{2}-\d+)/i);
  if (m) fixed.push(m[1].trim());
  return [...new Set(fixed.map((k) => k.replace(/\s+/g, ' ').slice(0, 80)))];
}

function statusFromRu(s, comment) {
  const t = `${s || ''} ${comment || ''}`.toLowerCase();
  if (/оплач/.test(t) && !/не\s*оплач/.test(t)) return 'paid';
  if (/на подпис|подписан/.test(t) && !/оплач/.test(t)) return 'signed';
  if (/аванс/.test(t)) return 'advance';
  if (/в работе|ожидаем|ждём|ждем/.test(t)) return 'sent';
  return 'sent';
}

function daysBetween(a, b) {
  const da = new Date(a + 'T00:00:00');
  const db = new Date(b + 'T00:00:00');
  if (Number.isNaN(da.getTime()) || Number.isNaN(db.getTime())) return null;
  return Math.round((db - da) / 86400000);
}

async function readXlsxRows(filePath) {
  const JSZip = require('jszip');
  const buf = fs.readFileSync(filePath);
  const zip = await JSZip.loadAsync(buf);
  const stripNs = (xml) => String(xml || '').replace(/(<\/?)[a-zA-Z0-9]+:/g, '$1');
  const wb = stripNs(await zip.file('xl/workbook.xml').async('string'));
  const ss = stripNs(await zip.file('xl/sharedStrings.xml').async('string'));
  const rels = await zip.file('xl/_rels/workbook.xml.rels').async('string');

  const sheetNames = [];
  let m;
  const sheetRe = /<sheet[^>]*name="([^"]+)"[^>]*r:id="([^"]+)"/g;
  while ((m = sheetRe.exec(wb))) sheetNames.push({ name: m[1], rid: m[2] });

  const ridToTarget = {};
  const relRe = /<Relationship\b([^>]+)>/g;
  while ((m = relRe.exec(rels))) {
    const attrs = m[1];
    const id = (attrs.match(/\bId="([^"]+)"/) || [])[1];
    const target = (attrs.match(/\bTarget="([^"]+)"/) || [])[1];
    if (id && target) ridToTarget[id] = target.replace(/^\//, '');
  }

  const shared = [];
  const siRe = /<si>([\s\S]*?)<\/si>/g;
  while ((m = siRe.exec(ss))) {
    const texts = [];
    const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = tRe.exec(m[1]))) {
      texts.push(tm[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    }
    shared.push(texts.join(''));
  }

  function colRow(ref) {
    const mm = ref.match(/^([A-Z]+)(\d+)$/);
    let col = 0;
    for (const ch of mm[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
    return { col, row: Number(mm[2]) };
  }

  const allRows = [];
  for (const sh of sheetNames) {
    const target = ridToTarget[sh.rid];
    if (!target) continue;
    const sheetPath = 'xl/' + target.replace(/^xl\//, '');
    const xml = stripNs(await zip.file(sheetPath).async('string'));
    const cells = {};
    const cRe = /<c r="([A-Z]+\d+)"([^>]*)>(?:[\s\S]*?<v>([\s\S]*?)<\/v>)?/g;
    while ((m = cRe.exec(xml))) {
      const { col, row } = colRow(m[1]);
      if (row > 500 || col > 16) continue;
      let val = null;
      if (/t="s"/.test(m[2] || '') && m[3] != null) val = shared[Number(m[3])];
      else if (m[3] != null) val = m[3];
      if (!cells[row]) cells[row] = {};
      cells[row][col] = val;
    }

    const header = cells[1] || {};
    const hText = Object.values(header).map((x) => String(x || '')).join(' | ');
    const amountExVat = /без\s*НДС/i.test(hText) || /2026/.test(sh.name);
    // 2026: J=10 expected; older: I/J vary — prefer col 10 then 9
    const maxRow = Math.max(0, ...Object.keys(cells).map(Number));
    let lastOrg = null;
    let lastTitle = null;

    for (let r = 2; r <= maxRow; r++) {
      const row = cells[r] || {};
      if (looksLikeOrg(row[1])) lastOrg = String(row[1]).trim();
      if (row[2] && String(row[2]).trim() && /[A-Za-zА-Яа-я]/.test(String(row[2]))) {
        lastTitle = String(row[2]).trim();
      }

      const amount = parseAmount(row[10] != null ? row[10] : row[9]);
      if (amount == null || amount < 1000) continue;

      const comment = String(row[13] != null ? row[13] : (row[11] != null ? row[11] : '') || '');
      const statusRaw = String(row[9] != null ? row[9] : row[8] || '');
      const actNo = extractActNo(comment);
      let actDate = parseLooseDate(row[7]) || dateFromActNo(actNo);
      // Prefer comment date if serial looks wrong vs act number
      const commentDate = (() => {
        const m2 = comment.match(/от\s+(\d{1,2})[./](\d{1,2})[./](\d{2,4})/);
        if (!m2) return null;
        let y = Number(m2[3]);
        if (y < 100) y += 2000;
        return `${y}-${String(m2[2]).padStart(2, '0')}-${String(m2[1]).padStart(2, '0')}`;
      })();
      if (commentDate) actDate = commentDate;
      else if (actNo && dateFromActNo(actNo)) actDate = dateFromActNo(actNo);

      const payDate = parseLooseDate(row[8]);
      const status = statusFromRu(statusRaw, comment);
      const title = lastTitle;
      const keys = extractContractKeys(title);

      allRows.push({
        sheet: sh.name,
        amount_ex_vat: amountExVat,
        org: lastOrg,
        title,
        amount,
        act_date: actDate,
        pay_date: payDate,
        status,
        act_no: actNo,
        contract_keys: keys,
        comment: comment.slice(0, 2000),
        row: r
      });
    }
  }
  return allRows;
}

async function findContract(pool, keys, org) {
  for (const key of keys) {
    const { rows } = await pool.query(
      `SELECT id, number, customer_inn, counterparty_id,
              coalesce(counterparty_name, customer_name) AS cp,
              postpay_days, postpay_day_type
         FROM contracts
        WHERE number ILIKE $1 OR number ILIKE $2
        ORDER BY id DESC LIMIT 5`,
      ['%' + key + '%', key]
    );
    if (rows[0]) return rows[0];
  }
  if (org) {
    const { rows } = await pool.query(
      `SELECT id, number, customer_inn, counterparty_id,
              coalesce(counterparty_name, customer_name) AS cp,
              postpay_days, postpay_day_type
         FROM contracts
        WHERE coalesce(counterparty_name, customer_name, '') ILIKE $1
        ORDER BY id DESC LIMIT 3`,
      ['%' + org.slice(0, 40).replace(/%/g, '') + '%']
    );
    if (rows.length === 1) return rows[0];
  }
  return null;
}

function normOrg(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/["«»„“”']/g, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^(ооо|ао|пао|зао|као|оао)\s+/i, '')
    .trim();
}

async function findCustomerInn(pool, org) {
  if (!org) return null;
  const soft = normOrg(org);
  if (soft.length < 3) return null;
  // Compare normalized names in SQL
  const { rows } = await pool.query(
    `SELECT inn, name FROM customers
      WHERE regexp_replace(
              lower(replace(replace(replace(replace(coalesce(name,''), '"', ' '), '«', ' '), '»', ' '), 'ё', 'е')),
              '\\s+', ' ', 'g'
            ) LIKE '%' || $1 || '%'
         OR regexp_replace(
              lower(replace(replace(replace(coalesce(name,''), '"', ''), '«', ''), '»', '')),
              '^(ооо|ао|пао|зао|као|оао)\\s+', ''
            ) LIKE '%' || $1 || '%'
      ORDER BY length(name) ASC
      LIMIT 8`,
    [soft.slice(0, 40)]
  );
  // Prefer exact-ish token (Шельф / Азот / УММ)
  const token = soft.split(/[\s\-–(]+/).filter((t) => t.length >= 3).slice(-1)[0];
  if (token && rows.length > 1) {
    const hit = rows.find((r) => normOrg(r.name).includes(token));
    if (hit) return String(hit.inn).replace(/\D/g, '') || null;
  }
  if (!rows[0]) return null;
  return String(rows[0].inn).replace(/\D/g, '') || null;
}

async function ensureContract(pool, r, report) {
  let c = await findContract(pool, r.contract_keys, r.org);
  if (c) {
    report.contract_linked += 1;
    if (!r.org && c.cp) r.org = c.cp;
    return c;
  }
  const number = r.contract_keys[0] || null;
  if (!number || !r.org) {
    report.contract_missing += 1;
    return null;
  }
  const inn = await findCustomerInn(pool, r.org);

  if (!APPLY) {
    report.contract_create += 1;
    return {
      id: null,
      number,
      customer_inn: inn,
      cp: r.org,
      postpay_days: null,
      postpay_day_type: 'calendar',
      _dry: true
    };
  }

  const ins = await pool.query(
    `INSERT INTO contracts (
       number, type, status, counterparty_name, customer_name, customer_inn, counterparty_id,
       postpay_days, postpay_day_type, is_active, created_at, updated_at
     ) VALUES (
       $1, 'customer', 'active', $2, $2, $3, $3,
       $4, 'calendar', true, NOW(), NOW()
     ) RETURNING id, number, customer_inn, counterparty_id,
                coalesce(counterparty_name, customer_name) AS cp,
                postpay_days, postpay_day_type`,
    [
      number,
      r.org,
      inn,
      null
    ]
  );
  report.contract_create += 1;
  return ins.rows[0];
}

async function findWork(pool, keys, org) {
  for (const key of keys) {
    const { rows } = await pool.query(
      `SELECT id, work_number, work_title, customer_name, customer_inn
         FROM works
        WHERE deleted_at IS NULL
          AND (work_title ILIKE $1 OR work_number ILIKE $1)
        ORDER BY id DESC LIMIT 5`,
      ['%' + key.slice(0, 40).replace(/%/g, '') + '%']
    );
    if (rows[0]) return rows[0];
  }
  return null;
}

async function main() {
  if (!fs.existsSync(FILE)) {
    console.error('File not found:', FILE);
    process.exit(1);
  }
  console.log('Reading', FILE, '→', DB_NAME, APPLY ? 'APPLY' : 'DRY-RUN');
  const rows = await readXlsxRows(FILE);
  console.log('Parsed payment rows:', rows.length);

  const pool = new Pool({
    host: process.env.PGHOST || '127.0.0.1',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'asgard',
    password: process.env.PGPASSWORD || '123456789',
    database: DB_NAME
  });

  const report = {
    created: 0,
    updated: 0,
    skipped: 0,
    paid: 0,
    open: 0,
    advance_inv: 0,
    contract_linked: 0,
    contract_create: 0,
    contract_missing: 0,
    work_linked: 0,
    with_inn: 0,
    projected_overdue: 0,
    projected_open_future: 0,
    projected_prelim: 0,
    errors: [],
    sample: []
  };

  const today = new Date();
  const todayIso = today.toISOString().slice(0, 10);

  try {
    if (CLEAN_IMP && APPLY) {
      const del = await pool.query(`DELETE FROM acts WHERE act_number LIKE 'IMP-%' RETURNING id`);
      console.log('Cleaned IMP acts:', del.rowCount);
    }

    // postpay medians per contract key
    const delayBuckets = new Map();

    for (const r of rows) {
      try {
        const contract = await ensureContract(pool, r, report);
        if (contract && !r.org && contract.cp) r.org = contract.cp;

        const work = await findWork(pool, r.contract_keys, r.org);
        if (work) report.work_linked += 1;

        let innDigits = null;
        if (contract && contract.customer_inn) {
          innDigits = String(contract.customer_inn).replace(/\D/g, '') || null;
        }
        if (!innDigits && work && work.customer_inn) {
          innDigits = String(work.customer_inn).replace(/\D/g, '') || null;
        }
        if (!innDigits && r.org) {
          innDigits = await findCustomerInn(pool, r.org);
        }
        if (innDigits) report.with_inn += 1;

        const isPaid = r.status === 'paid';
        const isAdvance = r.status === 'advance';
        const amountEx = r.amount_ex_vat ? r.amount : Math.round((r.amount / VAT) * 100) / 100;
        const amountGross = r.amount_ex_vat
          ? Math.round(r.amount * VAT * 100) / 100
          : r.amount;

        let status = isPaid ? 'paid' : (r.act_date ? 'signed' : 'sent');
        if (isAdvance && !isPaid) status = 'sent';

        // due: paid → keep pay_date; signed with pay_date → fixed; else prelim
        let due = r.pay_date || null;
        let prelim = true;
        if (isPaid) {
          due = r.pay_date || r.act_date || todayIso;
          prelim = false;
        } else if (r.act_date && r.pay_date) {
          due = r.pay_date;
          prelim = false;
        } else if (r.act_date && contract && contract.postpay_days != null) {
          // leave null — UI/service computes; or set fixed
          prelim = false;
          due = null; // will set after delay
        } else if (!r.act_date) {
          prelim = true;
          due = null; // schedule computes today+N — not overdue
        }

        // Infer delay for contract update
        if (r.act_date && r.pay_date && contract && contract.number) {
          const dlt = daysBetween(r.act_date, r.pay_date);
          if (dlt != null && dlt >= 0 && dlt <= 120) {
            const k = contract.number;
            if (!delayBuckets.has(k)) delayBuckets.set(k, []);
            delayBuckets.get(k).push(dlt);
          }
        }

        // Overdue projection (open schedule)
        if (!isPaid) {
          report.open += 1;
          if (prelim || !due) report.projected_prelim += 1;
          else if (due < todayIso) report.projected_overdue += 1;
          else report.projected_open_future += 1;
        } else report.paid += 1;

        const actNumber = r.act_no
          || `XLS-${r.sheet.replace(/\D/g, '') || 'X'}-${String(r.row).padStart(4, '0')}`;

        const payload = {
          act_number: actNumber,
          act_date: r.act_date || r.pay_date || todayIso,
          signed_date: r.act_date || null,
          paid_date: isPaid ? (r.pay_date || r.act_date || todayIso) : null,
          status,
          customer_name: r.org || (contract && contract.cp) || 'Не указан',
          customer_inn: innDigits,
          work_id: work ? work.id : null,
          contract_id: contract && contract.id ? contract.id : null,
          amount: amountEx,
          total_amount: amountGross,
          expected_amount: amountEx, // график в Excel 2026 — без НДС
          expected_payment_date: due,
          due_is_preliminary: prelim && !isPaid,
          description: [r.title, r.comment].filter(Boolean).join('\n').slice(0, 4000),
          act_type: 'registered',
          vat_pct: 22
        };

        if (report.sample.length < 25) {
          report.sample.push({
            act_number: payload.act_number,
            org: payload.customer_name,
            inn: innDigits,
            contract_id: payload.contract_id,
            contract_no: contract && contract.number,
            work_id: payload.work_id,
            amount_ex: amountEx,
            status: payload.status,
            due,
            prelim: payload.due_is_preliminary,
            sheet: r.sheet
          });
        }

        if (!APPLY) {
          report.created += 1;
          continue;
        }

        // idempotent: by act_number, else amount+org+due
        let existing = (await pool.query(
          `SELECT id FROM acts WHERE act_number = $1 LIMIT 1`, [payload.act_number]
        )).rows[0];
        if (!existing) {
          existing = (await pool.query(
            `SELECT id FROM acts
              WHERE coalesce(customer_name,'') = $1
                AND ABS(COALESCE(expected_amount, total_amount, 0) - $2) < 1
                AND ($3::date IS NULL OR expected_payment_date = $3 OR act_date = $3)
              LIMIT 1`,
            [payload.customer_name, payload.expected_amount, payload.expected_payment_date]
          )).rows[0];
        }

        if (existing) {
          await pool.query(
            `UPDATE acts SET
               status=$2, signed_date=$3, paid_date=$4, customer_name=$5, customer_inn=$6,
               work_id=COALESCE($7, work_id), contract_id=COALESCE($8, contract_id),
               amount=$9, vat_pct=$10, total_amount=$11,
               expected_payment_date=$12, due_is_preliminary=$13, expected_amount=$14,
               description=COALESCE(NULLIF($15,''), description),
               updated_at=NOW()
             WHERE id=$1`,
            [
              existing.id, payload.status, payload.signed_date, payload.paid_date,
              payload.customer_name, payload.customer_inn, payload.work_id, payload.contract_id,
              payload.amount, payload.vat_pct, payload.total_amount,
              payload.expected_payment_date, payload.due_is_preliminary, payload.expected_amount,
              payload.description
            ]
          );
          report.updated += 1;
        } else {
          await pool.query(
            `INSERT INTO acts (
               act_number, act_date, status, work_id, contract_id, customer_name, customer_inn,
               description, amount, vat_pct, total_amount, signed_date, paid_date, act_type,
               expected_payment_date, due_is_preliminary, expected_amount, created_at, updated_at
             ) VALUES (
               $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,NOW(),NOW()
             )`,
            [
              payload.act_number, payload.act_date, payload.status, payload.work_id,
              payload.contract_id, payload.customer_name, payload.customer_inn,
              payload.description, payload.amount, payload.vat_pct, payload.total_amount,
              payload.signed_date, payload.paid_date, payload.act_type,
              payload.expected_payment_date, payload.due_is_preliminary, payload.expected_amount
            ]
          );
          report.created += 1;
        }

        // Advance invoice only when explicitly advance
        if (isAdvance && !isPaid && contract && contract.id) {
          const invNo = `АВ-${actNumber}`;
          const ex = await pool.query(`SELECT id FROM invoices WHERE invoice_number=$1`, [invNo]);
          if (!ex.rows[0]) {
            await pool.query(
              `INSERT INTO invoices (
                 invoice_number, invoice_date, status, invoice_type, customer_name, customer_inn,
                 work_id, contract_id, amount, vat_pct, total_amount, due_date, description,
                 created_at, updated_at
               ) VALUES (
                 $1,$2,'sent','advance',$3,$4,$5,$6,$7,22,$8,$9,$10,NOW(),NOW()
               )`,
              [
                invNo, payload.act_date, payload.customer_name, payload.customer_inn,
                payload.work_id, payload.contract_id, payload.amount, payload.total_amount,
                payload.expected_payment_date, payload.description
              ]
            );
            report.advance_inv += 1;
          }
        }
      } catch (e) {
        report.errors.push(String(e.message || e));
      }
    }

    // Update postpay_days on contracts from median delay (calendar)
    if (APPLY) {
      for (const [number, arr] of delayBuckets.entries()) {
        arr.sort((a, b) => a - b);
        const mid = arr[Math.floor(arr.length / 2)];
        if (mid == null) continue;
        await pool.query(
          `UPDATE contracts
              SET postpay_days = COALESCE(postpay_days, $2),
                  postpay_day_type = COALESCE(NULLIF(postpay_day_type,''), 'calendar'),
                  updated_at = NOW()
            WHERE number = $1 AND (postpay_days IS NULL OR postpay_days = 0)`,
          [number, mid]
        );
      }

      // Backfill INN from contract, then fuzzy from customers
      await pool.query(`
        UPDATE acts a
           SET customer_inn = regexp_replace(coalesce(c.customer_inn, c.counterparty_id::text, ''), '\\D', '', 'g'),
               updated_at = NOW()
          FROM contracts c
         WHERE a.contract_id = c.id
           AND coalesce(a.customer_inn, '') = ''
           AND coalesce(c.customer_inn, c.counterparty_id::text, '') <> ''`);

      await pool.query(`
        UPDATE acts a
           SET customer_inn = cu.inn,
               updated_at = NOW()
          FROM customers cu
         WHERE coalesce(a.customer_inn, '') = ''
           AND coalesce(a.customer_name, '') <> ''
           AND regexp_replace(lower(replace(replace(replace(cu.name, '"', ''), '«', ''), '»', '')), '\\s+', ' ', 'g')
               LIKE '%' || regexp_replace(
                 lower(replace(replace(replace(replace(a.customer_name, '"', ''), '«', ''), '»', ''), 'ё', 'е')),
                 '^(ооо|ао|пао|зао|као|оао)\\s+', ''
               ) || '%'`);

      // Same org spelling variants under one INN (Газпром нефть шельф)
      await pool.query(`
        UPDATE acts a
           SET customer_inn = x.inn, updated_at = NOW()
          FROM (
            SELECT regexp_replace(customer_inn,'\\D','','g') AS inn
              FROM acts
             WHERE customer_inn IS NOT NULL AND btrim(customer_inn) <> ''
               AND customer_name ILIKE '%шельф%'
             LIMIT 1
          ) x
         WHERE coalesce(a.customer_inn,'') = ''
           AND a.customer_name ILIKE '%шельф%'
           AND coalesce(x.inn,'') <> ''`);

      // УММ / Азот / ЮНИКС — из contracts по имени
      await pool.query(`
        UPDATE acts a
           SET customer_inn = regexp_replace(coalesce(c.customer_inn,''), '\\D', '', 'g'),
               contract_id = coalesce(a.contract_id, c.id),
               updated_at = NOW()
          FROM contracts c
         WHERE coalesce(a.customer_inn,'') = ''
           AND coalesce(c.customer_inn,'') <> ''
           AND (
             (a.customer_name ILIKE '%УММ%' AND coalesce(c.counterparty_name, c.customer_name, '') ILIKE '%УММ%')
             OR (a.customer_name ILIKE '%Азот%' AND coalesce(c.counterparty_name, c.customer_name, '') ILIKE '%Азот%')
             OR (a.customer_name ILIKE '%ЮНИКС%' AND coalesce(c.counterparty_name, c.customer_name, '') ILIKE '%ЮНИКС%')
             OR (a.customer_name ILIKE '%шельф%' AND coalesce(c.counterparty_name, c.customer_name, '') ILIKE '%шельф%')
           )`);
    }
  } finally {
    await pool.end();
  }

  const outDir = path.join(__dirname, '..', 'tests', 'reports');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'INFLOW-XLSX-IMPORT.json');
  const summary = {
    file: FILE,
    db: DB_NAME,
    apply: APPLY,
    at: new Date().toISOString(),
    rows: rows.length,
    report,
    note: [
      '2026 amounts stored as expected_amount WITHOUT VAT; total_amount = ×1.22',
      'Open unpaid without act_date → due_is_preliminary (не просрочка)',
      'Paid → status=paid (скрыты в графике по умолчанию)',
      'customer_inn + contract_id обязательны для карточек'
    ]
  };
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2), 'utf8');
  console.log(JSON.stringify({
    apply: APPLY,
    db: DB_NAME,
    rows: rows.length,
    created: report.created,
    updated: report.updated,
    paid: report.paid,
    open: report.open,
    projected_overdue: report.projected_overdue,
    projected_prelim: report.projected_prelim,
    projected_open_future: report.projected_open_future,
    contract_linked: report.contract_linked,
    contract_create: report.contract_create,
    with_inn: report.with_inn,
    work_linked: report.work_linked,
    errors: report.errors.length,
    report: outPath
  }, null, 2));
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

module.exports = {
  readXlsxRows,
  extractContractKeys,
  ensureContract,
  findContract
};

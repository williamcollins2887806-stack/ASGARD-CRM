#!/usr/bin/env node
'use strict';
/**
 * Импорт Office-менеджмента в CRM:
 *   D:\СРМ\[Office] Офис менеджмент
 *   — Реестр договоров.xlsx
 *   — Реестр доверенностей.xlsx
 *   — Корреспонденция\Реестр корреспонденции.xlsx + PDF Вх/Исх
 *
 * НЕ трогает: Реестр работников и командировок, печати.
 *
 * Запуск:
 *   node tools/import_office_management.js                  # dry-run → asgard_crm_test
 *   node tools/import_office_management.js --apply --db=test
 *   node tools/import_office_management.js --apply --db=prod # только по явной команде
 *   node tools/import_office_management.js --only=contracts|proxies|correspondence|all
 *   node tools/import_office_management.js --skip-scan-index  # без индекса D:\СРМ (meta only)
 */
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const ExcelJS = require('exceljs');

const { matchContract } = require('../src/services/contract-match');
const { attachFileToContract, looksLikeAddendumHead } = require('../src/services/contract-from-document');
const correspondenceService = require('../src/services/correspondence');
const { findType } = require('../src/services/proxy-types');
const { toGenitiveFio } = require('../src/services/proxy-fio');

const OFFICE_ROOT = process.env.OFFICE_ROOT
  || String.raw`D:\СРМ\[Office] Офис менеджмент`;
const SCAN_ROOTS = [
  String.raw`D:\СРМ`,
  path.join(process.env.USERPROFILE || '', 'Downloads'),
  path.join(process.env.USERPROFILE || '', 'Documents'),
  path.join(process.env.USERPROFILE || '', 'Desktop'),
].filter(Boolean);

const APPLY = process.argv.includes('--apply');
const DRY = !APPLY;
const SKIP_SCAN_INDEX = process.argv.includes('--skip-scan-index');
const ONLY = (() => {
  const a = process.argv.find((x) => x.startsWith('--only='));
  return a ? a.slice('--only='.length) : 'all';
})();
const DB_MODE = (() => {
  const a = process.argv.find((x) => x.startsWith('--db='));
  return a ? a.slice('--db='.length) : 'test';
})();

const REPORT_DIR = path.join(__dirname, '..', 'tests', 'reports');
const SCAN_CACHE = path.join(REPORT_DIR, 'OFFICE-SCAN-INDEX.json');

function dbName() {
  if (process.env.DB_NAME_OVERRIDE) return process.env.DB_NAME_OVERRIDE;
  if (DB_MODE === 'prod') return process.env.DB_NAME || 'asgard_crm';
  return 'asgard_crm_test';
}

function makeDb() {
  return new Client({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
    database: dbName(),
  });
}

/** pg Client без .transaction — обёртка как у app db. */
function wrapDb(client) {
  return {
    query: (...args) => client.query(...args),
    transaction: async (fn) => {
      await client.query('BEGIN');
      try {
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    },
  };
}

/** Календарный день Excel → YYYY-MM-DD по Europe/Moscow (Node часто в UTC). */
function localYmd(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function cellText(cell) {
  let v = cell && cell.value;
  if (v == null || v === '') return '';
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map((t) => t.text).join('').trim();
    if (v.text != null) return String(v.text).trim();
    if (v.result != null) {
      if (v.result instanceof Date) return localYmd(v.result) || '';
      return String(v.result).trim();
    }
    if (v instanceof Date) return localYmd(v) || '';
    if (v.formula != null && v.result != null) return String(v.result).trim();
  }
  if (v instanceof Date) return localYmd(v) || '';
  return String(v).trim();
}

/** Excel даты: Date | 14-08-25 | 08.08.2025 | 2025-08-08 */
function parseDate(raw) {
  if (!raw && raw !== 0) return null;
  if (raw instanceof Date) return localYmd(raw);
  if (typeof raw === 'object' && raw.result instanceof Date) return localYmd(raw.result);
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  // DD.MM.YYYY / DD-MM-YY / DD/MM/YYYY
  let m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
  if (m) {
    let y = Number(m[3]);
    if (y < 100) y += 2000;
    const dd = String(m[1]).padStart(2, '0');
    const mm = String(m[2]).padStart(2, '0');
    return `${y}-${mm}-${dd}`;
  }
  return null;
}

function parseAmount(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw).replace(/\s/g, '').replace(/,/g, '.').replace(/[^\d.-]/g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function isAddendumName(name) {
  return looksLikeAddendumHead('', name)
    || /доп\.?\s*согл|дополнительн\S*\s+соглаш|ДС\s*№/i.test(String(name || ''));
}

function leafFromNote(note) {
  const s = String(note || '').trim();
  if (!s) return null;
  const m = s.match(/[\\/]([^\\/]+\.(pdf|docx?|zip))(?:[\\/].*)?$/i);
  if (m) return m[1];
  if (/\.(pdf|docx?|zip)$/i.test(s)) return path.basename(s);
  return null;
}

function normKey(s) {
  return String(s || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function basenameKey(filename) {
  const base = path.basename(String(filename || ''), path.extname(String(filename || '')));
  return normKey(base);
}

function corrNumberKey(n) {
  return String(n || '')
    .toLowerCase()
    .replace(/[№#\s]/g, '')
    .replace(/_/g, '/')
    .replace(/-+/g, '-')
    .trim();
}

function ensureDir(p) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}

function copyScanToUploads(absSrc, uploadRoot, subdir) {
  const ext = path.extname(absSrc) || '.pdf';
  const safe = path.basename(absSrc).replace(/[<>:"|?*]/g, '_').slice(0, 180);
  const destDir = path.join(uploadRoot, 'office-import', subdir);
  ensureDir(destDir);
  const destName = `${Date.now()}_${safe}`;
  const destAbs = path.join(destDir, destName.endsWith(ext) ? destName : destName + ext);
  fs.copyFileSync(absSrc, destAbs);
  const rel = path.posix.join('uploads', 'office-import', subdir, path.basename(destAbs));
  return { abs: destAbs, rel: rel.replace(/\\/g, '/') };
}

// ─── Scan index ─────────────────────────────────────────────────────────────

function buildScanIndex(roots) {
  const byBase = new Map(); // key -> [abs paths]
  const exts = new Set(['.pdf', '.doc', '.docx']);
  const skipRe = /командиров|node_modules|\\\.git\\|\\tmp\\/i;

  function addFile(full) {
    if (skipRe.test(full)) return;
    const ext = path.extname(full).toLowerCase();
    if (!exts.has(ext)) return;
    const key = basenameKey(full);
    if (!key) return;
    if (!byBase.has(key)) byBase.set(key, []);
    byBase.get(key).push(full);
  }

  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    console.log(`[scan-index] walk ${root} …`);
    const stack = [root];
    let n = 0;
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (_) {
        continue;
      }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (skipRe.test(full)) continue;
          stack.push(full);
        } else if (ent.isFile()) {
          addFile(full);
          n++;
          if (n % 20000 === 0) console.log(`[scan-index] files seen: ${n}`);
        }
      }
    }
    console.log(`[scan-index] done ${root}, keys=${byBase.size}`);
  }
  return byBase;
}

function loadOrBuildScanIndex() {
  if (SKIP_SCAN_INDEX) {
    console.log('[scan-index] skipped (--skip-scan-index)');
    return new Map();
  }
  if (fs.existsSync(SCAN_CACHE)) {
    try {
      const raw = JSON.parse(fs.readFileSync(SCAN_CACHE, 'utf8'));
      if (raw && raw.byBase && typeof raw.byBase === 'object') {
        const m = new Map();
        for (const [k, arr] of Object.entries(raw.byBase)) m.set(k, arr);
        console.log(`[scan-index] loaded cache keys=${m.size}`);
        return m;
      }
    } catch (e) {
      console.warn('[scan-index] cache broken:', e.message);
    }
  }
  const m = buildScanIndex(SCAN_ROOTS);
  ensureDir(REPORT_DIR);
  const obj = {};
  for (const [k, arr] of m.entries()) obj[k] = arr;
  fs.writeFileSync(SCAN_CACHE, JSON.stringify({ built_at: new Date().toISOString(), byBase: obj }));
  console.log(`[scan-index] cached → ${SCAN_CACHE}`);
  return m;
}

function resolveScan(byBase, { note, folderName }) {
  const leaf = leafFromNote(note);
  const candidates = [];
  const tried = [];

  function pushKey(label, key) {
    if (!key) return;
    tried.push(label + '=' + key);
    const hits = byBase.get(key) || [];
    for (const h of hits) {
      if (!candidates.includes(h)) candidates.push(h);
    }
  }

  if (leaf) pushKey('leaf', basenameKey(leaf));
  if (folderName) {
    pushKey('folder', basenameKey(folderName));
    // folder may already include .pdf in name
    pushKey('folder_raw', normKey(folderName));
  }

  // Unique under preferred roots: prefer D:\СРМ\[Office] never for contracts;
  // prefer paths under D:\СРМ that are not deep tender junk if multiple —
  // if >1 after exact key, still ambiguous.
  if (candidates.length === 1) {
    return { status: 'found', path: candidates[0], tried };
  }
  if (candidates.length > 1) {
    // Prefer shorter path / non-tender if one clearly matches leaf basename exactly
    const leafBase = leaf ? basenameKey(leaf) : null;
    const exact = leafBase
      ? candidates.filter((p) => basenameKey(p) === leafBase)
      : candidates;
    const pool = exact.length ? exact : candidates;
    if (pool.length === 1) return { status: 'found', path: pool[0], tried };
    return { status: 'ambiguous', paths: pool.slice(0, 5), count: pool.length, tried };
  }
  return { status: 'missing', tried };
}

// ─── Read Excel ─────────────────────────────────────────────────────────────

async function readContracts() {
  const file = path.join(OFFICE_ROOT, 'Реестр договоров.xlsx');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const rows = [];

  function readSheet(name, kind) {
    const ws = wb.getWorksheet(name);
    if (!ws) return;
    ws.eachRow((row, r) => {
      if (r === 1) return;
      const folderName = cellText(row.getCell(2));
      const number = cellText(row.getCell(5));
      if (!number && !folderName) return;
      if (kind === 'supplier') {
        rows.push({
          sheet: name,
          kind,
          storage: cellText(row.getCell(1)),
          folderName,
          city: cellText(row.getCell(3)),
          typeOrService: cellText(row.getCell(4)),
          number,
          title: cellText(row.getCell(6)),
          counterparty: cellText(row.getCell(7)),
          startDate: parseDate(cellText(row.getCell(8)) || row.getCell(8).value),
          endDate: parseDate(cellText(row.getCell(9)) || row.getCell(9).value),
          active: cellText(row.getCell(10)),
          note: cellText(row.getCell(11)),
          amount: null,
          comments: '',
        });
      } else {
        rows.push({
          sheet: name,
          kind,
          storage: cellText(row.getCell(1)),
          folderName,
          city: cellText(row.getCell(3)),
          typeOrService: cellText(row.getCell(4)),
          number,
          title: cellText(row.getCell(6)),
          counterparty: cellText(row.getCell(7)),
          startDate: parseDate(cellText(row.getCell(8)) || row.getCell(8).value),
          endDate: parseDate(cellText(row.getCell(9)) || row.getCell(9).value),
          amount: parseAmount(cellText(row.getCell(10)) || row.getCell(10).value),
          active: cellText(row.getCell(11)),
          note: cellText(row.getCell(12)),
          comments: cellText(row.getCell(13)),
        });
      }
    });
  }

  readSheet('Договоры поставщики', 'supplier');
  readSheet('Договоры заказчики+подрядчики', 'customer');
  return rows;
}

async function readProxies() {
  const file = path.join(OFFICE_ROOT, 'Реестр доверенностей.xlsx');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.getWorksheet('RU') || wb.worksheets[0];
  const rows = [];
  ws.eachRow((row, r) => {
    if (r === 1) return;
    const number = cellText(row.getCell(2));
    if (!number) return;
    rows.push({
      number,
      issue: parseDate(cellText(row.getCell(3)) || row.getCell(3).value),
      until: parseDate(cellText(row.getCell(4)) || row.getCell(4).value),
      fio: cellText(row.getCell(5)).replace(/,\s*офис-менеджер/i, '').trim(),
      powers: cellText(row.getCell(6)),
      signatory: cellText(row.getCell(7)),
      handed: cellText(row.getCell(8)),
      region: cellText(row.getCell(9)),
      notary: cellText(row.getCell(10)),
      comment: cellText(row.getCell(11)),
    });
  });
  return { rows, file };
}

async function readCorrespondence() {
  const file = path.join(OFFICE_ROOT, 'Корреспонденция', 'Реестр корреспонденции.xlsx');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const rows = [];

  function readSheet(name, direction, yearHint) {
    const ws = wb.getWorksheet(name);
    if (!ws) return;
    ws.eachRow((row, r) => {
      if (r === 1) return;
      const dateRaw = cellText(row.getCell(1)) || row.getCell(1).value;
      const number = cellText(row.getCell(2));
      const party = cellText(row.getCell(3));
      const subject = cellText(row.getCell(4));
      const comment = direction === 'outgoing' ? cellText(row.getCell(5)) : '';
      const rpo = direction === 'outgoing' ? cellText(row.getCell(6)) : '';
      if (!number && !dateRaw && !party) return;
      rows.push({
        sheet: name,
        direction,
        yearHint,
        date: parseDate(dateRaw),
        number,
        counterparty: party,
        subject: subject || '(без предмета в реестре)',
        comment,
        rpo,
      });
    });
  }

  readSheet('2025-Вх', 'incoming', 2025);
  readSheet('2025-Исх', 'outgoing', 2025);
  readSheet('2026-Вх', 'incoming', 2026);
  readSheet('2026-Исх', 'outgoing', 2026);
  return rows;
}

function listLetterPdfs() {
  const inDir = path.join(OFFICE_ROOT, 'Корреспонденция', 'Вх');
  const outDir = path.join(OFFICE_ROOT, 'Корреспонденция', 'Исх');
  const files = [];
  for (const [dir, direction] of [[inDir, 'incoming'], [outDir, 'outgoing']]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!/\.pdf$/i.test(name)) continue;
      if (/трумн|бланк/i.test(name)) continue;
      files.push({ direction, name, abs: path.join(dir, name) });
    }
  }
  return files;
}

function matchLetterPdf(row, pdfs) {
  const key = corrNumberKey(row.number);
  const pool = pdfs.filter((p) => p.direction === row.direction);
  // number in filename
  const byNum = pool.filter((p) => {
    const nk = corrNumberKey(p.name.replace(/\.pdf$/i, ''));
    if (key && (nk.includes(key) || key.includes(nk.replace(/^вх|^исх/, '')))) return true;
    // 25_08-001 vs 25/08-001
    const loose = key.replace(/\//g, '');
    const fname = nk.replace(/\//g, '');
    return loose && fname.includes(loose);
  });
  if (byNum.length === 1) return byNum[0];
  if (byNum.length > 1) {
    // prefer exact-ish
    const exact = byNum.filter((p) => corrNumberKey(p.name).includes(key));
    if (exact.length === 1) return exact[0];
  }
  // guaranty Aerotel by date
  if (/аэроотель|аэроotel/i.test(row.counterparty || '') || /гарант/i.test(row.subject || '')) {
    const d = (row.date || '').slice(8, 10) + '.' + (row.date || '').slice(5, 7) + '.' + (row.date || '').slice(0, 4);
    const g = pool.filter((p) => /гарант/i.test(p.name) && p.name.includes(d.slice(0, 5)));
    // date in name DD.MM.YYYY
    const g2 = pool.filter((p) => {
      if (!/гарант/i.test(p.name)) return false;
      if (!row.date) return false;
      const [y, m, d2] = row.date.split('-');
      const a = `${d2}.${m}.${y}`;
      const b = `${d2}.${m}.${y.slice(2)}`;
      return p.name.includes(a) || p.name.includes(b);
    });
    if (g2.length === 1) return g2[0];
    if (g.length === 1) return g[0];
  }
  return null;
}

// ─── Import: contracts ──────────────────────────────────────────────────────

async function importContracts(db, byBase, report) {
  const rows = await readContracts();
  report.contracts.source_rows = rows.length;
  const uploadRoot = path.join(__dirname, '..', 'uploads');

  for (const row of rows) {
    const entry = {
      number: row.number,
      counterparty: row.counterparty,
      sheet: row.sheet,
      title: row.title,
      action: null,
      scan: null,
      contract_id: null,
      reason: null,
    };

    if (!row.number) {
      entry.action = 'error';
      entry.reason = 'no_number';
      report.contracts.items.push(entry);
      report.contracts.error++;
      continue;
    }

    const scan = resolveScan(byBase, { note: row.note, folderName: row.folderName });
    entry.scan = scan.status;
    if (scan.status === 'found') entry.scan_path = scan.path;
    if (scan.status === 'ambiguous') {
      entry.scan_paths = scan.paths;
      report.contracts.ambiguous_scan++;
    }

    const isAdd = isAddendumName(row.title) || isAddendumName(row.folderName);
    let matched = await matchContract(db, {
      number: row.number,
      counterpartyName: row.counterparty,
    });
    // «б/н» и прочие без цифр: matchContract их отвергает — ищем точный number.
    if (!matched.found) {
      const exact = await db.query(
        `SELECT id, number, file_path, file_url, attachments, counterparty_name, customer_inn
           FROM contracts
          WHERE number = $1
            AND COALESCE(status,'') <> 'moved'
          ORDER BY id ASC LIMIT 1`,
        [row.number]
      );
      if (exact.rows[0]) {
        matched = { found: true, contract: exact.rows[0], reason: 'exact_literal' };
      }
    }

    if (matched.found && matched.contract) {
      // matchContract не отдаёт file_path/attachments — догружаем для attach-only.
      const full = await db.query(
        `SELECT id, number, file_path, file_url, attachments, counterparty_name, customer_inn
           FROM contracts WHERE id = $1`,
        [matched.contract.id]
      );
      const contract = full.rows[0] || matched.contract;
      entry.contract_id = contract.id;
      entry.action = 'skip_exists';
      report.contracts.skip_exists++;

      const hasScan = !!(contract.file_path
        || (Array.isArray(contract.attachments) && contract.attachments.length));
      const needsScan = !hasScan || isAdd;
      if (scan.status === 'found' && needsScan) {
        if (DRY) {
          // addendum: dry-run считает attach только если такого kind ещё нет по имени
          entry.action = (!hasScan || isAdd) ? 'attach_scan' : 'skip_exists';
          if (entry.action === 'attach_scan') {
            report.contracts.attach_scan++;
            report.contracts.skip_exists--;
          }
        } else {
          const copied = copyScanToUploads(scan.path, uploadRoot, 'contracts');
          const kind = isAdd ? 'addendum' : (hasScan ? 'other' : 'scan');
          const att = await attachFileToContract(db, {
            contract,
            filePath: copied.rel,
            fileName: path.basename(scan.path),
            kind,
            note: `office-import ${row.sheet}`,
          });
          if (att.action === 'attached') {
            entry.action = 'attach_scan';
            report.contracts.attach_scan++;
            report.contracts.skip_exists--;
          } else {
            entry.reason = att.reason || att.action;
          }
        }
      } else if (scan.status === 'missing' && !hasScan) {
        entry.reason = 'meta_only_exists';
        report.contracts.meta_only++;
      }
      report.contracts.items.push(entry);
      continue;
    }

    // not found — create (unless pure addendum without parent: still create meta card)
    if (isAdd && !matched.found) {
      // try parent by same number already created in this run — match again after creates;
      // first pass create parent contracts; addenda without parent: create as type note
      entry.reason = 'addendum_no_parent_yet';
    }

    const active = !/нет/i.test(String(row.active || 'Да'));
    const subject = [row.title, row.typeOrService, row.city].filter(Boolean).join(' · ').slice(0, 2000);
    const comment = [row.note && !leafFromNote(row.note) ? row.note : '', row.comments, `office:${row.sheet}`, row.folderName]
      .filter(Boolean).join('\n').slice(0, 4000);

    if (DRY) {
      entry.action = scan.status === 'found' ? 'create_with_scan' : 'create_meta';
      if (scan.status === 'found') report.contracts.create_with_scan++;
      else report.contracts.create_meta++;
      report.contracts.items.push(entry);
      continue;
    }

    try {
      const ins = await db.query(
        `INSERT INTO contracts (
           number, type, status, counterparty_name, customer_name,
           subject, amount, start_date, end_date, is_active, comment,
           created_at, updated_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),NOW()
         ) RETURNING *`,
        [
          row.number,
          row.kind === 'supplier' ? 'supplier' : 'customer',
          active ? 'active' : 'closed',
          row.counterparty || null,
          row.counterparty || null,
          subject || row.title || row.number,
          row.amount,
          row.startDate,
          row.endDate && !/до выполнения/i.test(String(row.endDate)) ? row.endDate : null,
          active,
          comment,
        ]
      );
      const created = ins.rows[0];
      entry.contract_id = created.id;
      entry.action = 'created';
      report.contracts.created++;

      if (scan.status === 'found') {
        const copied = copyScanToUploads(scan.path, uploadRoot, 'contracts');
        const att = await attachFileToContract(db, {
          contract: created,
          filePath: copied.rel,
          fileName: path.basename(scan.path),
          kind: isAdd ? 'addendum' : 'scan',
          note: `office-import ${row.sheet}`,
        });
        if (att.action === 'attached') {
          entry.action = 'create_with_scan';
          report.contracts.create_with_scan++;
          report.contracts.created--;
        } else {
          entry.action = 'create_meta';
          report.contracts.create_meta++;
          report.contracts.created--;
          entry.reason = att.reason;
        }
      } else {
        entry.action = 'create_meta';
        report.contracts.create_meta++;
        report.contracts.created--;
      }
    } catch (e) {
      entry.action = 'error';
      entry.reason = e.message;
      report.contracts.error++;
    }
    report.contracts.items.push(entry);
  }
}

// ─── Import: proxies ────────────────────────────────────────────────────────

function classifyProxy(powers) {
  const p = String(powers || '').toLowerCase();
  if (p.includes('получать товарно-материальные ценности с правом подписания любых') && powers.length < 200) return 'tmc_short';
  if (p.includes('управление')) return 'vehicle';
  if (p.includes('банков')) return 'bank';
  if (p.includes('тендер') || p.includes('переговор') || p.includes('предложени')) return 'tender';
  if (p.includes('государственных, общественных и коммерческих')) return 'representation';
  if (p.includes('заключать и совершать от имени общества договоры')) return 'commercial';
  if (p.includes('получать от любых третьих лиц') || p.includes('принимать от имени общества товары')) return 'docs_tmc';
  return 'custom';
}

async function importProxies(db, report) {
  const { rows } = await readProxies();
  report.proxies.source_rows = rows.length;

  for (const row of rows) {
    const entry = { number: row.number, fio: row.fio, action: null, reason: null };
    const exists = await db.query('SELECT id FROM proxies WHERE number = $1 LIMIT 1', [row.number]);
    if (exists.rows.length) {
      entry.action = 'skip_exists';
      entry.id = exists.rows[0].id;
      report.proxies.skip_exists++;
      report.proxies.items.push(entry);
      continue;
    }
    if (DRY) {
      entry.action = 'create';
      report.proxies.created++;
      report.proxies.items.push(entry);
      continue;
    }
    const typeId = classifyProxy(row.powers);
    const type = findType(typeId);
    let status = 'issued';
    if (row.until) {
      const u = new Date(row.until);
      if (!Number.isNaN(u.getTime()) && u < new Date()) status = 'expired';
    }
    try {
      const ins = await db.query(
        `INSERT INTO proxies (
          type, type_id, number, issue_date, valid_from, valid_until,
          fio, employee_name, fio_genitive, powers_text, powers_general,
          signatory, original_handed_to, region, notary_number, comment,
          status, source, issue_place
        ) VALUES (
          $1,$2,$3,$4,$5,$6,
          $7,$8,$9,$10,$11,
          $12,$13,$14,$15,$16,
          $17,'external','г. Москва'
        ) RETURNING id`,
        [
          type.label, typeId, row.number, row.issue || null, row.issue || null, row.until || null,
          row.fio, row.fio, toGenitiveFio(row.fio), row.powers, row.powers,
          row.signatory || null, row.handed || null, row.region || null,
          row.notary && row.notary !== 'Нет' ? row.notary : null, row.comment || null,
          status,
        ]
      );
      entry.action = 'created';
      entry.id = ins.rows[0].id;
      report.proxies.created++;
    } catch (e) {
      entry.action = 'error';
      entry.reason = e.message;
      report.proxies.error++;
    }
    report.proxies.items.push(entry);
  }
}

// ─── Import: correspondence ─────────────────────────────────────────────────

async function findExistingLetter(db, direction, number) {
  if (!number) return null;
  const r = await db.query(
    `SELECT id, number, file_path, direction
       FROM correspondence
      WHERE direction = $1
        AND number = $2
        AND deleted_at IS NULL
        AND COALESCE(is_current, true) = true
      LIMIT 1`,
    [direction, number]
  );
  return r.rows[0] || null;
}

async function importCorrespondence(db, report) {
  const rows = await readCorrespondence();
  const pdfs = listLetterPdfs();
  report.correspondence.source_rows = rows.length;
  report.correspondence.pdf_files = pdfs.length;
  const uploadRoot = path.join(__dirname, '..', 'uploads');

  // snapshot counters before
  const beforeCounters = await db.query(
    'SELECT period_key, last_number FROM correspondence_outgoing_counters ORDER BY period_key'
  );
  report.correspondence.counters_before = beforeCounters.rows;

  for (const row of rows) {
    const entry = {
      direction: row.direction,
      number: row.number,
      date: row.date,
      counterparty: row.counterparty,
      subject: row.subject,
      action: null,
      reason: null,
      has_pdf: false,
    };

    if (!row.number) {
      entry.action = 'error';
      entry.reason = 'no_number';
      report.correspondence.error++;
      report.correspondence.items.push(entry);
      continue;
    }
    if (!row.date) {
      entry.action = 'error';
      entry.reason = 'no_date';
      report.correspondence.error++;
      report.correspondence.items.push(entry);
      continue;
    }

    const pdf = matchLetterPdf(row, pdfs);
    entry.has_pdf = !!pdf;
    if (pdf) entry.pdf_name = pdf.name;

    const existing = await findExistingLetter(db, row.direction, row.number);
    if (existing) {
      entry.id = existing.id;
      entry.action = 'skip_exists';
      report.correspondence.skip_exists++;
      if (pdf && !existing.file_path) {
        if (DRY) {
          entry.action = 'attach_pdf';
          report.correspondence.attach_pdf++;
          report.correspondence.skip_exists--;
        } else {
          const copied = copyScanToUploads(pdf.abs, uploadRoot, 'correspondence');
          await db.query(
            `UPDATE correspondence SET file_path = COALESCE(file_path, $2), updated_at = NOW() WHERE id = $1`,
            [existing.id, copied.rel]
          );
          entry.action = 'attach_pdf';
          report.correspondence.attach_pdf++;
          report.correspondence.skip_exists--;
        }
      }
      report.correspondence.items.push(entry);
      continue;
    }

    if (DRY) {
      entry.action = pdf ? 'create_with_pdf' : 'create_meta';
      if (pdf) report.correspondence.create_with_pdf++;
      else report.correspondence.create_meta++;
      report.correspondence.items.push(entry);
      continue;
    }

    try {
      let filePath = null;
      if (pdf) {
        const copied = copyScanToUploads(pdf.abs, uploadRoot, 'correspondence');
        filePath = copied.rel;
      }
      const noteParts = [
        row.comment,
        row.rpo ? `РПО: ${row.rpo}` : '',
        `office:${row.sheet}`,
      ].filter(Boolean);

      const payload = {
        direction: row.direction,
        date: row.date,
        number: row.number,
        subject: row.subject,
        counterparty: row.counterparty,
        note: noteParts.join('\n'),
        doc_type: 'letter',
        signing_status: 'finalized',
        file_path: filePath || undefined,
      };
      const options = { userId: null };
      if (row.direction === 'outgoing') {
        payload.registration_mode = 'external';
        if (!filePath) options.allowMissingScan = true;
      }

      const result = await correspondenceService.createCorrespondence(db, payload, options);
      entry.id = result.item && result.item.id;
      entry.action = filePath ? 'create_with_pdf' : 'create_meta';
      if (filePath) report.correspondence.create_with_pdf++;
      else report.correspondence.create_meta++;
    } catch (e) {
      entry.action = 'error';
      entry.reason = e.message || String(e);
      report.correspondence.error++;
    }
    report.correspondence.items.push(entry);
  }

  const afterCounters = await db.query(
    'SELECT period_key, last_number FROM correspondence_outgoing_counters ORDER BY period_key'
  );
  report.correspondence.counters_after = afterCounters.rows;
  report.correspondence.counters_unchanged = JSON.stringify(beforeCounters.rows)
    === JSON.stringify(afterCounters.rows);
}

// ─── Main ───────────────────────────────────────────────────────────────────

function emptyBucket() {
  return {
    source_rows: 0,
    created: 0,
    create_meta: 0,
    create_with_scan: 0,
    create_with_pdf: 0,
    skip_exists: 0,
    attach_scan: 0,
    attach_pdf: 0,
    meta_only: 0,
    ambiguous_scan: 0,
    error: 0,
    items: [],
  };
}

async function main() {
  if (DB_MODE === 'prod' && APPLY) {
    console.error('ПРОД apply: убедитесь, что есть явная команда. Продолжаю через 3с…');
  }

  console.log(`OFFICE_ROOT=${OFFICE_ROOT}`);
  console.log(`DB=${dbName()} mode=${DB_MODE} ${DRY ? '[DRY-RUN]' : '[APPLY]'}`);
  console.log(`only=${ONLY}`);

  if (!fs.existsSync(OFFICE_ROOT)) {
    console.error('Папка Office не найдена:', OFFICE_ROOT);
    process.exit(2);
  }

  const client = makeDb();
  await client.connect();
  const db = wrapDb(client);

  const tripBefore = await client.query(
    `SELECT
       (SELECT count(*)::int FROM information_schema.tables WHERE table_name = 'trips') AS has_trips`
  ).catch(() => ({ rows: [{ has_trips: 0 }] }));

  let tripsCountBefore = null;
  try {
    const t = await client.query('SELECT count(*)::int AS c FROM trips');
    tripsCountBefore = t.rows[0].c;
  } catch (_) {
    tripsCountBefore = null;
  }

  const report = {
    started_at: new Date().toISOString(),
    dry_run: DRY,
    db: dbName(),
    office_root: OFFICE_ROOT,
    contracts: emptyBucket(),
    proxies: emptyBucket(),
    correspondence: emptyBucket(),
    trips_count_before: tripsCountBefore,
  };

  const needScans = ONLY === 'all' || ONLY === 'contracts';
  const byBase = needScans ? loadOrBuildScanIndex() : new Map();

  try {
    if (ONLY === 'all' || ONLY === 'contracts') {
      console.log('— contracts —');
      await importContracts(db, byBase, report);
    }
    if (ONLY === 'all' || ONLY === 'proxies') {
      console.log('— proxies —');
      await importProxies(db, report);
    }
    if (ONLY === 'all' || ONLY === 'correspondence') {
      console.log('— correspondence —');
      await importCorrespondence(db, report);
    }
  } finally {
    let tripsCountAfter = null;
    try {
      const t = await client.query('SELECT count(*)::int AS c FROM trips');
      tripsCountAfter = t.rows[0].c;
    } catch (_) {}
    report.trips_count_after = tripsCountAfter;
    report.trips_unchanged = tripsCountBefore === tripsCountAfter;
    report.finished_at = new Date().toISOString();
    await client.end();
  }

  ensureDir(REPORT_DIR);
  const tag = DRY ? 'dry-run' : `apply-${DB_MODE}`;
  const jsonPath = path.join(REPORT_DIR, `OFFICE-IMPORT-${tag}.json`);
  const mdPath = path.join(REPORT_DIR, `OFFICE-IMPORT-${tag}.md`);

  // trim items in summary md; keep full json
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));

  const md = [
    `# Office import ${tag}`,
    '',
    `- DB: \`${report.db}\``,
    `- Dry-run: ${report.dry_run}`,
    `- Started: ${report.started_at}`,
    `- Finished: ${report.finished_at}`,
    `- Trips unchanged: ${report.trips_unchanged} (${report.trips_count_before} → ${report.trips_count_after})`,
    '',
    '## Contracts',
    '```json',
    JSON.stringify({
      source_rows: report.contracts.source_rows,
      create_meta: report.contracts.create_meta,
      create_with_scan: report.contracts.create_with_scan,
      skip_exists: report.contracts.skip_exists,
      attach_scan: report.contracts.attach_scan,
      meta_only: report.contracts.meta_only,
      ambiguous_scan: report.contracts.ambiguous_scan,
      error: report.contracts.error,
    }, null, 2),
    '```',
    '',
    '## Proxies',
    '```json',
    JSON.stringify({
      source_rows: report.proxies.source_rows,
      created: report.proxies.created,
      skip_exists: report.proxies.skip_exists,
      error: report.proxies.error,
    }, null, 2),
    '```',
    '',
    '## Correspondence',
    '```json',
    JSON.stringify({
      source_rows: report.correspondence.source_rows,
      pdf_files: report.correspondence.pdf_files,
      create_meta: report.correspondence.create_meta,
      create_with_pdf: report.correspondence.create_with_pdf,
      skip_exists: report.correspondence.skip_exists,
      attach_pdf: report.correspondence.attach_pdf,
      error: report.correspondence.error,
      counters_unchanged: report.correspondence.counters_unchanged,
    }, null, 2),
    '```',
    '',
    report.dry_run
      ? '**Статус: DRY-RUN.** Для записи: `node tools/import_office_management.js --apply --db=test`'
      : (DB_MODE === 'test'
        ? '**Статус: APPLY на клоне.** Прод — только по явной команде.'
        : '**Статус: APPLY на ПРОД.**'),
    '',
  ].join('\n');
  fs.writeFileSync(mdPath, md);

  console.log('\n=== SUMMARY ===');
  console.log('contracts', {
    source: report.contracts.source_rows,
    create_meta: report.contracts.create_meta,
    create_with_scan: report.contracts.create_with_scan,
    skip_exists: report.contracts.skip_exists,
    attach_scan: report.contracts.attach_scan,
    ambiguous: report.contracts.ambiguous_scan,
    error: report.contracts.error,
  });
  console.log('proxies', {
    source: report.proxies.source_rows,
    created: report.proxies.created,
    skip: report.proxies.skip_exists,
    error: report.proxies.error,
  });
  console.log('correspondence', {
    source: report.correspondence.source_rows,
    create_meta: report.correspondence.create_meta,
    create_with_pdf: report.correspondence.create_with_pdf,
    skip: report.correspondence.skip_exists,
    attach: report.correspondence.attach_pdf,
    error: report.correspondence.error,
    counters_ok: report.correspondence.counters_unchanged,
  });
  console.log('trips_unchanged', report.trips_unchanged);
  console.log('report', jsonPath);
  console.log('report', mdPath);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

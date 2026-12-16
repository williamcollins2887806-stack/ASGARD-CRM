#!/usr/bin/env node
'use strict';

/**
 * tools/backfill_closing_docs.js
 *
 * V498: пройти по ВСЕЙ почте и привязать закрывающие документы (УПД, СФ, акт,
 * чек) к их счетам.
 *
 * ЗАЧЕМ. Заказчик 16.11.2026: «если на почту приходят УПД или СФ или акт или
 * чек по какому-то счёту — добавить в карточку и отметить, что скан получен.
 * Если не получилось связать — строку не создавать». И далее: «пройтись по
 * всем письмам и привязать закрывашки, УПД, СФ, акты если есть».
 *
 * До этой правки intake отклонял всё, что не счёт, поэтому документы лежали
 * в почте без следа в карточках.
 *
 * ЗАПУСК
 *   node tools/backfill_closing_docs.js            # dry-run, только отчёт
 *   node tools/backfill_closing_docs.js --apply    # привязать
 *   node tools/backfill_closing_docs.js --days=180 # окно (по умолчанию 365)
 *
 * Отчёт: tests/reports/CLOSING-BACKFILL.json
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';
try { require(path.join(ROOT, 'node_modules/dotenv')).config({ path: path.join(ROOT, '.env') }); } catch (_) {}

const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
const pool = new Pool({
  connectionString: process.env.DATABASE_URL
    || `postgres://asgard:${process.env.DB_PASSWORD}@localhost/asgard_crm`,
});

const APPLY = process.argv.includes('--apply');
const DAYS = (() => {
  const a = process.argv.find((x) => x.startsWith('--days='));
  const n = a ? parseInt(a.split('=')[1], 10) : 365;
  return Number.isFinite(n) && n > 0 ? n : 365;
})();

const db = { query: (s, p) => pool.query(s, p) };

(async () => {
  const report = {
    started_at: new Date().toISOString(),
    apply: APPLY,
    days: DAYS,
    passes: {},
  };
  console.log(`режим: ${APPLY ? 'ПРИМЕНЕНИЕ' : 'dry-run'} · окно ${DAYS} дн.`);

  const closing = require(path.join(ROOT, 'src/services/closing-intake'));
  const classifier = require(path.join(ROOT, 'src/services/doc-classifier'));
  const pdfOcr = require(path.join(ROOT, 'src/services/pdf-ocr'));

  const ownInn = await classifier.ownInn(db).catch(() => '');

  // ─── Проход 1: отклонённые вложения (rejected) ────────────────────────────
  {
    const lost = (await db.query(`
      SELECT i.id AS intake_id, i.email_id, i.attachment_id, i.error,
             a.filename, a.mime_type, a.file_path,
             e.subject, e.thread_id, e.in_reply_to
        FROM doc_email_intake i
        JOIN emails e ON e.id = i.email_id
        LEFT JOIN email_attachments a ON a.id = i.attachment_id
       WHERE i.status = 'rejected'
         AND i.error LIKE 'not_invoice:%'
         AND e.email_date > NOW() - ($1 || ' days')::interval
       ORDER BY e.email_date DESC`, [String(DAYS)])).rows;

    const out = { scanned: lost.length, attached: 0, unlinked: 0, skipped: 0, errors: 0, details: [] };
    for (const r of lost) {
      if (!r.file_path) { out.skipped += 1; continue; }
      try {
        const full = path.isAbsolute(r.file_path)
          ? r.file_path
          : path.join(ROOT, String(r.file_path).replace(/^\/?uploads\//i, 'uploads/'));
        if (!fs.existsSync(full)) { out.skipped += 1; continue; }

        let text = '';
        if (/pdf/i.test(r.mime_type || '')) {
          const res = await pdfOcr.ocrPdfPath(full, r.filename).catch(() => null);
          text = (res && res.text) || '';
        } else if (/image\//i.test(r.mime_type || '')) {
          const buf = fs.readFileSync(full);
          const res = await pdfOcr.ocrImageBuffer(buf, r.mime_type, r.filename).catch(() => null);
          text = (res && res.text) || '';
        }
        if (!String(text).trim()) { out.skipped += 1; continue; }

        const cls = classifier.classifyDocument(text, { ownInn });
        if (!closing.isClosingKind(cls, text, r.filename)) { out.skipped += 1; continue; }

        const res = await closing.attachClosingDoc(db, {
          cls, parsed: {}, text,
          emailId: r.email_id, attachmentId: r.attachment_id,
          filePath: r.file_path, fileName: r.filename,
          email: { thread_id: r.thread_id, in_reply_to: r.in_reply_to },
          log: console, dryRun: !APPLY,
        });
        if (res.status === 'closing' || res.status === 'closing_already' || res.status === 'closing_attach') {
          out.attached += 1;
          out.details.push({ email_id: r.email_id, file: r.filename, doc_id: res.doc_id, kind: res.kind });
        } else {
          out.unlinked += 1;
          out.details.push({ email_id: r.email_id, file: r.filename, unlinked: true, kind: res.kind });
        }
      } catch (e) {
        out.errors += 1;
        out.details.push({ email_id: r.email_id, file: r.filename, error: e.message });
      }
    }
    report.passes.rejected = out;
    console.log(`\n[1] отклонённые: ${out.scanned} · привязано ${out.attached} · без счёта ${out.unlinked} · пропущено ${out.skipped}`);
  }

  // ─── Проход 2: PDF, не проходившие intake ─────────────────────────────────
  {
    const missed = (await db.query(`
      SELECT a.id AS attachment_id, a.email_id, a.filename, a.mime_type, a.file_path,
             e.thread_id, e.in_reply_to
        FROM email_attachments a
        JOIN emails e ON e.id = a.email_id
       WHERE a.mime_type = 'application/pdf'
         AND e.email_date > NOW() - ($1 || ' days')::interval
         AND NOT EXISTS (SELECT 1 FROM doc_email_intake i WHERE i.attachment_id = a.id)
       ORDER BY e.email_date DESC`, [String(DAYS)])).rows;

    const out = { scanned: missed.length, attached: 0, unlinked: 0, skipped: 0, errors: 0, details: [] };
    for (const r of missed) {
      if (!r.file_path) { out.skipped += 1; continue; }
      try {
        const full = path.isAbsolute(r.file_path)
          ? r.file_path
          : path.join(ROOT, String(r.file_path).replace(/^\/?uploads\//i, 'uploads/'));
        if (!fs.existsSync(full)) { out.skipped += 1; continue; }

        const res = await pdfOcr.ocrPdfPath(full, r.filename).catch(() => null);
        const text = (res && res.text) || '';
        if (!String(text).trim()) { out.skipped += 1; continue; }

        const cls = classifier.classifyDocument(text, { ownInn });
        if (!closing.isClosingKind(cls, text, r.filename)) { out.skipped += 1; continue; }

        const att = await closing.attachClosingDoc(db, {
          cls, parsed: {}, text,
          emailId: r.email_id, attachmentId: r.attachment_id,
          filePath: r.file_path, fileName: r.filename,
          email: { thread_id: r.thread_id, in_reply_to: r.in_reply_to },
          log: console, dryRun: !APPLY,
        });
        if (['closing', 'closing_already', 'closing_attach'].includes(att.status)) {
          out.attached += 1;
          out.details.push({ email_id: r.email_id, file: r.filename, doc_id: att.doc_id, kind: att.kind });
        } else {
          out.unlinked += 1;
          out.details.push({ email_id: r.email_id, file: r.filename, unlinked: true, kind: att.kind });
        }
      } catch (e) {
        out.errors += 1;
        out.details.push({ email_id: r.email_id, file: r.filename, error: e.message });
      }
    }
    report.passes.missed = out;
    console.log(`\n[2] PDF вне intake: ${out.scanned} · привязано ${out.attached} · без счёта ${out.unlinked} · пропущено ${out.skipped}`);
  }

  // ─── Проход 3: строки-дубли от УПД/актов, заведённые как счёт ─────────────
  //
  // ВАЖНО (поймано на dry-run): сравнивать ТОЛЬКО по сумме нельзя. Пары вида
  // «BP-7784 / BP-8308» и «ФР-714 / ФР-12927» — это РАЗНЫЕ счета на одну сумму,
  // а не дубли. Схлопывание по сумме уничтожило бы живые документы.
  //
  // Правила (оба строгие):
  //   1. Номера совпадают после нормализации (латиница/кириллица, дефисы) —
  //      явный дубль одного счёта в двух PDF;
  //   2. Одна из строк — закрывающий документ (УПД/СФ/акт в имени файла) при
  //      той же сумме и том же ИНН — переносим его в closing_json счёта.
  {
    const dedup = require(path.join(ROOT, 'src/services/doc-dedup'));
    const rows = (await db.query(`
      SELECT id, invoice_number, amount_gross, counterparty_inn, counterparty_name,
             original_path_url, payment_invoice_id, pay_status, package_type, created_at
        FROM doc_registry
       WHERE deleted_at IS NULL AND dir = 'in' AND package_type = 'invoice'
         AND created_at > NOW() - ($1 || ' days')::interval
       ORDER BY id DESC LIMIT 800`, [String(DAYS)])).rows;

    const out = { scanned: 0, merged: 0, moved_to_closing: 0, details: [] };
    const byAmount = new Map();
    for (const r of rows) {
      const cents = Math.round((Number(r.amount_gross) || 0) * 100);
      if (!cents) continue;
      if (!byAmount.has(cents)) byAmount.set(cents, []);
      byAmount.get(cents).push(r);
    }

    // ВАЖНО: `\bУПД\b` с кириллицей НЕ работает — в JS `\b` считается только
    // по ASCII-слову, поэтому «УПД _9390» им не ловится (проверено на реальном
    // файле «АГПЗ ЧУЗ КБ РЖД-МЕДИЦИНА УПД _9390 от 31.10.26.pdf»). Явные
    // lookaround по буквам кириллицы.
    const CLOSING_FILE_RE = /(универсальн\S*\s+передаточн|(?<![а-яё])УПД(?![а-яё])|сч[её]т[-\s]*фактур|кассов\S*\s+чек|товарн\S*\s+чек|торг[-\s]?12|акт\s+(выполненных|оказанных|сдачи))/i;
    const closing = require(path.join(ROOT, 'src/services/closing-intake'));

    // V498: сначала собираем пары по СОВПАДЕНИЮ НОМЕРА, потом уже по файлу.
    //
    // Дефект dry-run: обход шёл «каждый с каждым», и первым обрабатывался
    // неверный кандидат (2204 «ВР-8308» с 1518 «BP-7784»), после чего пара
    // 2204/2205 уже не проверялась как дубль по номеру. Теперь два прохода.
    const handled = new Set();
    const applyDup = async (keep, dup, reason) => {      if (handled.has(dup.id) || handled.has(keep.id)) return false;
      if (dup.pay_status === 'paid') {
        out.details.push({ keep: keep.id, dup: dup.id, skipped: 'dup_paid' });
        return false;
      }
      out.details.push({ keep: keep.id, dup: dup.id, reason, applied: APPLY });
      if (APPLY) {
        await db.query(
          `UPDATE doc_registry
              SET deleted_at = NOW(),
                  incomplete_reasons = array_append(COALESCE(incomplete_reasons,'{}'::text[]), $2),
                  updated_at = NOW()
            WHERE id = $1`, [dup.id, 'duplicate_of:' + keep.id]);
        await db.query(
          `UPDATE payment_invoices SET status='rejected', payment_status='rejected', updated_at=NOW()
            WHERE doc_registry_id=$1 AND status IN ('awaiting_dir','pending_payment','draft')`,
          [dup.id]).catch(() => {});
        out.merged += 1;
      }
      handled.add(dup.id);
      return true;
    };

    // Проход 3a: одинаковый нормализованный номер.
    for (const [, group] of byAmount) {
      if (group.length < 2) continue;
      const byName = new Map();
      for (const r of group) {
        const n = dedup.normDocNumber(r.invoice_number);
        if (!n) continue;
        if (!byName.has(n)) byName.set(n, []);
        byName.get(n).push(r);
      }
      for (const [, same] of byName) {
        if (same.length < 2) continue;
        // Оставляем строку с заявкой на оплату (она «живая»).
        const keeper = same.find((x) => x.payment_invoice_id) || same[0];
        for (const x of same) {
          if (x.id === keeper.id) continue;
          out.scanned += 1;
          await applyDup(keeper, x, 'same_number');
        }
      }
    }

    // Проход 3b: закрывающий документ рядом со счётом (разные номера, одна сумма).
    //
    // ВАЖНО: кандидатом на «счёт» не может быть наше собственное исходящее
    // письмо (строка 2225: контрагент «Асгард-Сервис», сумма 30 853 ₽). Оно
    // попадало в ту же сумму, что УПД ЧУЗ, и УПД привязался бы к нам самим.
    const ownInnNorm = String(ownInn || '').replace(/\D/g, '');
    const ownNameNorm = dedup.normOrgName('ООО «Асгард-Сервис»');
    const isOwnDoc = (r) => {
      const inn = String(r.counterparty_inn || '').replace(/\D/g, '');
      const nm = dedup.normOrgName(r.counterparty_name);
      return (ownInnNorm && inn === ownInnNorm)
        || (ownNameNorm && nm && /асгард/.test(nm));
    };

    for (const [, group] of byAmount) {
      if (group.length < 2) continue;
      for (const closingRow of group) {
        if (handled.has(closingRow.id)) continue;
        if (isOwnDoc(closingRow)) continue;
        if (!CLOSING_FILE_RE.test(String(closingRow.original_path_url || ''))) continue;
        const invoiceRow = group.find((x) => x.id !== closingRow.id
          && !isOwnDoc(x)
          && !CLOSING_FILE_RE.test(String(x.original_path_url || ''))
          && !handled.has(x.id)
          && (!String(x.counterparty_inn || '') || !String(closingRow.counterparty_inn || '')
            || String(x.counterparty_inn).replace(/\D/g, '') === String(closingRow.counterparty_inn).replace(/\D/g, '')));
        if (!invoiceRow) continue;
        out.scanned += 1;
        out.details.push({
          invoice: invoiceRow.id, closing_row: closingRow.id,
          action: 'move_to_closing', applied: APPLY,
        });
        if (APPLY) {
          try {
            await closing.attachClosingDoc(db, {
              cls: { kind: 'waybill', is_invoice: false },
              parsed: {
                invoice_number: closingRow.invoice_number,
                amount_gross: closingRow.amount_gross,
                counterparty_inn: closingRow.counterparty_inn,
                counterparty_name: closingRow.counterparty_name,
              },
              text: '', emailId: null, attachmentId: null,
              filePath: closingRow.original_path_url,
              fileName: String(closingRow.original_path_url || '').split('/').pop(),
              log: console, dryRun: false,
              // V498: закрывающий документ заведён отдельной строкой — она не
              // должна привязаться сама к себе.
              excludeDocId: closingRow.id,
            });
            await db.query(
              `UPDATE doc_registry
                  SET deleted_at = NOW(),
                      incomplete_reasons = array_append(COALESCE(incomplete_reasons,'{}'::text[]), $2),
                      updated_at = NOW()
                WHERE id = $1`, [closingRow.id, 'moved_to_closing_of:' + invoiceRow.id]);
            await db.query(
              `UPDATE payment_invoices SET status='rejected', payment_status='rejected', updated_at=NOW()
                WHERE doc_registry_id=$1 AND status IN ('awaiting_dir','pending_payment','draft')`,
              [closingRow.id]).catch(() => {});
            out.moved_to_closing += 1;
          } catch (e) {
            out.details.push({ error: e.message, invoice: invoiceRow.id });
          }
        }
        handled.add(closingRow.id);
      }
    }
    report.passes.duplicates = out;
    console.log(`\n[3] дубли: просмотрено пар ${out.scanned} · схлопнуто по номеру ${out.merged}`
      + ` · закрывающих перенесено ${out.moved_to_closing}`);
  }

  // ─── Итог ────────────────────────────────────────────────────────────────
  report.finished_at = new Date().toISOString();
  const outPath = path.join(ROOT, 'tests/reports/CLOSING-BACKFILL.json');
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(`\nотчёт: ${outPath}`);
  } catch (e) {
    console.warn('отчёт не записан: ' + e.message);
  }

  console.log('\n════════ ИТОГ ════════');
  console.log(`отклонённых привязано: ${report.passes.rejected.attached} из ${report.passes.rejected.scanned}`);
  console.log(`PDF вне intake привязано: ${report.passes.missed.attached} из ${report.passes.missed.scanned}`);
  console.log(`пар-дублей схлопнуто: ${report.passes.duplicates.merged} из ${report.passes.duplicates.scanned}`);
  if (!APPLY) console.log('\n(dry-run) для применения: --apply');

  await pool.end();
})().catch((e) => {
  console.error('FATAL', e && e.message, e && e.stack);
  process.exit(1);
});

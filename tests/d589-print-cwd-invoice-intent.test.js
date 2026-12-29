#!/usr/bin/env node
'use strict';
/**
 * D-589 (26.12.2026) — два дефекта из разбора логов 26.12:
 *
 * 1) Печать JPG падала 500 «Не удалось преобразовать изображение (.jpg) в PDF»:
 *    в корне приложения лежал файл-артефакт `-quality`, а `convert` запускался с
 *    cwd = /var/www/asgard-crm → ImageMagick брал файл как свою опцию.
 *    Лечение: нейтральный cwd (os.tmpdir) + запасной `-define jpeg:quality`.
 *
 * 2) PATCH /api/payment-invoices/:id с одними «Согласовать до»/«Срочный»
 *    отвечал 409 для счетов в pending_payment/rework (карточка реестра всегда
 *    слала этот PATCH) — расширили canFixIntent и убрали ложный PATCH из doc-hub.
 *
 * Запуск: node tests/d589-print-cwd-invoice-intent.test.js
 */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; return; }
  fail++;
  console.log(`FAIL  ${name}\n      ожидалось: ${JSON.stringify(expected)}\n      получено:  ${JSON.stringify(actual)}`);
}

const ROOT = path.resolve(__dirname, '..');

/* ─── 1. Печать: convert не зависит от cwd ────────────────────────────────── */
const ps = fs.readFileSync(path.join(ROOT, 'src/services/print-service.js'), 'utf8');
check('print-service: run() задаёт нейтральный cwd',
  /execFile\(cmd, args, \{[\s\S]*?cwd:\s*opts\.cwd \|\| os\.tmpdir\(\)/.test(ps), true);
check('print-service: imageToPdf есть запасной -define jpeg:quality',
  /'-define', 'jpeg:quality=92'/.test(ps), true);

const pv = fs.readFileSync(path.join(ROOT, 'src/services/preview.js'), 'utf8');
check('preview: tiffToPng запускает convert с cwd = temp-каталог',
  /execFileAsync\(bin, args, \{[^}]*cwd:\s*dir/.test(pv), true);
check('preview: есть запасной -define jpeg:quality',
  /'-define', 'jpeg:quality=88'/.test(pv), true);

const av = fs.readFileSync(path.join(ROOT, 'src/services/employee-avatar.js'), 'utf8');
check('employee-avatar: exec() spawn с нейтральным cwd',
  /spawn\(cmd, args, \{\s*cwd:\s*opts\.cwd \|\| os\.tmpdir\(\)/.test(av), true);

/* ─── 2. Счета: можно править срок/срочность до оплаты ────────────────────── */
const pi = fs.readFileSync(path.join(ROOT, 'src/routes/payment-invoices.js'), 'utf8');
check('canFixIntent: разрешён в pending_payment',
  /canFixIntent\s*=[\s\S]{0,400}\['draft', 'awaiting_dir', 'pending_payment', 'rejected', 'rework'\]/.test(pi), true);
check('canFixIntent: запрещён при следах оплаты (hasPaymentFacts)',
  /canFixIntent\s*=[\s\S]{0,600}!hasPaymentFacts\(pay\)/.test(pi), true);
check('canFixIntent: запрещён на паузе',
  /canFixIntent\s*=[\s\S]{0,700}!isInvoicePaused\(pay\)/.test(pi), true);

const dr = fs.readFileSync(path.join(ROOT, 'src/routes/doc-registry.js'), 'utf8');
check('doc-registry: отдаёт payment_intent_editable',
  /out\.payment_intent_editable\s*=/.test(dr), true);
check('doc-registry: paid счёт → payment_intent_editable=false',
  /hasMoneyTraces\s*=\s*[\s\S]{0,400}paySt === 'paid'/.test(dr), true);

const dh = fs.readFileSync(path.join(ROOT, 'public/assets/js/doc-hub.js'), 'utf8');
check('doc-hub: PATCH заявки только при payment_intent_editable !== false',
  /row\.payment_invoice_id && row\.payment_intent_editable !== false/.test(dh), true);
check('doc-hub: ошибка PATCH показывается тостом (не молчит)',
  /тост|toast\('Срок согласования'/.test(dh), true);
check('doc-hub: поля дедлайна/срочности disabled, когда нельзя',
  /drApprovalDeadline[\s\S]{0,120}canEditIntent \? '' : 'disabled/.test(dh), true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

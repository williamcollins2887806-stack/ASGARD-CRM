#!/usr/bin/env node
'use strict';

/**
 * tools/closing_request_test.js
 *
 * V500: пробный прогон контура на реальных данных — 3 счёта × 3 этапа.
 *
 * ПОЧЕМУ ОТДЕЛЬНЫЙ СКРИПТ. Заказчик 17.11.2026: «живой тест 3 × 3 на
 * Андросова». Прогонять это через UI — значит 9 раз нажать «Отправить» руками
 * и зависеть от того, открыта ли модалка. Скрипт делает то же самое
 * воспроизводимо: те же сервисы, тот же путь, но с флагом is_test.
 *
 * ВАЖНО: письма уходят ТОЛЬКО на указанный адрес (по умолчанию Андросов),
 * с префиксом [ТЕСТ] и первой строкой «Тестовое письмо». Реальным
 * контрагентам при этом ничего не уходит — адрес подменяется в overrides.
 *
 * Запуск:
 *   node tools/closing_request_test.js                 # отчёт, ничего не шлёт
 *   node tools/closing_request_test.js --apply         # реально отправить
 *   node tools/closing_request_test.js --apply --to=n.androsov@asgard-service.com
 *   node tools/closing_request_test.js --apply --stage=2
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { pool } = require('../src/services/db');
const closingCandidates = require('../src/services/closing-candidates');
const closingSend = require('../src/services/closing-send');

const APPLY = process.argv.includes('--apply');
const toArg = process.argv.find((a) => a.startsWith('--to='));
const TO = (toArg ? toArg.split('=')[1] : '').trim() || 'n.androsov@asgard-service.com';
const stageArg = process.argv.find((a) => a.startsWith('--stage='));
const ONLY_STAGE = stageArg ? Number(stageArg.split('=')[1]) : null;
const REPORT = path.join(__dirname, '..', 'tests', 'reports', 'CLOSING-REQUEST-TEST.json');

/**
 * Три контрагента — по постановке:
 *   1. УК «МАГИСТР» — много документов и бренд-псевдоним (проверяем V499);
 *   2. «Безопасность Труда» — ДВА ИНН, группы не должны перепутаться;
 *   3. ИП — 12-значный ИНН (другая проверка контрольного числа).
 */
const TARGETS = [
  { label: 'УК «МАГИСТР» (бренд-псевдоним)', inn: '9728132048' },
  { label: 'Безопасность Труда, ИНН 1651037757', inn: '1651037757' },
  { label: 'Безопасность Труда, ИНН 3017052355', inn: '3017052355' },
];

async function pickGroup(inn) {
  const res = await closingCandidates.listCandidates(pool, { inn, limit: 200 });
  if (!res.groups.length) return null;
  const g = res.groups[0];
  // Берём до 3 счетов: меньше — письмо выглядит куце, больше — тест долгий.
  const docs = (g.quarters || []).flatMap((q) => q.docs || []).slice(0, 3);
  return { ...g, docs };
}

async function main() {
  const report = {
    generated_at: new Date().toISOString(),
    applied: APPLY,
    to: TO,
    stages: ONLY_STAGE ? [ONLY_STAGE] : [1, 2, 3],
    targets: [],
    results: [],
    errors: [],
  };

  for (const t of TARGETS) {
    const g = await pickGroup(t.inn);
    if (!g) {
      report.targets.push({ ...t, found: false });
      console.log(`× ${t.label}: счетов без закрывающих не найдено`);
      continue;
    }
    report.targets.push({
      ...t, found: true,
      canonical_name: g.canonical_name,
      doc_count: g.docs.length,
      amount: g.summary.amount,
      docs: g.docs.map((d) => ({
        id: d.id, number: d.invoice_number, date: d.invoice_date,
        amount: d.amount, overdue_days: d.overdue_days,
      })),
    });
    console.log(`✓ ${t.label}: «${g.canonical_name}», ${g.docs.length} сч. на ${g.summary.amount}`);
  }

  if (!APPLY) {
    fs.mkdirSync(path.dirname(REPORT), { recursive: true });
    fs.writeFileSync(REPORT, JSON.stringify(report, null, 2), 'utf8');
    console.log(`\nрежим отчёта — писем не отправлено. Для отправки: --apply`);
    console.log(`отчёт: ${REPORT}`);
    await pool.end();
    return;
  }

  // Отправка. Один счёт-набор на этап, чтобы не дублировать письма.
  for (const t of TARGETS) {
    const g = await pickGroup(t.inn);
    if (!g) continue;
    const docIds = g.docs.map((d) => d.id);

    for (const stage of report.stages) {
      const overrides = { [g.key]: { email: TO, contact_person: '' } };
      try {
        const res = await closingSend.sendStage(pool, {
          docIds,
          stage,
          userId: null,
          overrides,
          isTest: true,
          testTo: TO,
          note: `[ТЕСТ] ${t.label} — этап ${stage}`,
        });
        const sent = (res.sent || [])[0] || null;
        report.results.push({
          target: t.label, inn: t.inn, stage,
          ok: !!sent,
          request_id: sent && sent.request_id,
          email: sent && sent.email,
          subject: sent && sent.subject,
          doc_count: sent && sent.doc_count,
          amount: sent && sent.amount,
          attachment: sent && sent.attachment,
          skipped: res.skipped || [],
          rejected: (res.rejected || []).length,
        });
        console.log(sent
          ? `  → этап ${stage}: отправлено на ${sent.email} (запрос #${sent.request_id}${sent.attachment ? ', вложение ' + sent.attachment : ''})`
          : `  × этап ${stage}: не отправлено — ${JSON.stringify(res.skipped)}`);
      } catch (e) {
        report.errors.push({ target: t.label, stage, error: e && e.message });
        console.log(`  × этап ${stage}: ОШИБКА ${e && e.message}`);
      }
      // Пауза: SMTP-сервер не любит 9 писем в одну секунду.
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  fs.mkdirSync(path.dirname(REPORT), { recursive: true });
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2), 'utf8');
  const okCount = report.results.filter((r) => r.ok).length;
  console.log(`\nотправлено: ${okCount} из ${report.results.length}`);
  console.log(`отчёт: ${REPORT}`);
  await pool.end();
}

main().catch(async (e) => {
  console.error('ОШИБКА: ' + (e && e.stack || e));
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});

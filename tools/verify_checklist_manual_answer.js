'use strict';

/**
 * tools/verify_checklist_manual_answer.js — регрессия «обоснуй свой ответ»
 * (30.11.2026).
 *
 * ── Дефект ────────────────────────────────────────────────────────────────
 * Коммит b5d2eac5 (22.11) вешал «отмечено вручную» на КАЖДЫЙ `input` в поле
 * ответа. Из-за этого обычный ответ РП (позвонил клиенту, записал) уходил
 * на бэк как `{source:'rp_manual'}` и требовал причины — анализ нельзя было
 * закрыть: «почему вы вводите ответы вручную».
 *
 * ── Что проверяем (в настоящем chromium, не по чтению кода) ───────────────
 *   1. набрал текст → бейдж «заполнил РП», поля причины НЕТ (скрыто);
 *   2. collect() отдаёт строку, а не объект с rp_manual;
 *   3. missing пуст — обычный ответ закрывает обязательный пункт;
 *   4. «Закрыть без ответа» → причина показывается, пункт закрыт (is-done);
 *   5. снято без ответа и без причины → пункт в missing с need_reason;
 *   6. выбрал причину → missing пуст, ответ уходит как rp_manual+reason;
 *   7. «Вернуть ответ» → пометка снимается, причина скрывается.
 *
 * Запуск: node tools/verify_checklist_manual_answer.js
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');

const C = { red: '\x1b[31m', green: '\x1b[32m', dim: '\x1b[2m', off: '\x1b[0m' };

let failed = 0;
let total = 0;
function check(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? C.green + 'PASS' : C.red + 'FAIL'}${C.off}  ${name}${detail ? C.dim + '  — ' + detail + C.off : ''}`);
}

(async () => {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch (_) { chromium = null; }
  if (!chromium) {
    console.log(C.red + 'playwright не найден — гейт не может проверить поведение формы' + C.off);
    process.exit(1);
  }

  const fileUrl = (p) => 'file:///' + p.replace(/\\/g, '/').replace(/ /g, '%20');
  const fixture = path.join(os.tmpdir(), 'asgard-checklist-manual.html');
  fs.writeFileSync(fixture, `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="host"></div>
<script src="${fileUrl(path.join(PUBLIC, 'assets/js/ui.js'))}"></script>
<script src="${fileUrl(path.join(PUBLIC, 'assets/js/analysis_checklist.js'))}"></script>
</body></html>`, 'utf8');

  const browser = await chromium.launch();
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));

  try {
    await page.goto(fileUrl(fixture));
    await page.waitForTimeout(200);

    const loaded = await page.evaluate(() => !!(window.AsgardAnalysisChecklist));
    if (!loaded) throw new Error('AsgardAnalysisChecklist не загрузился');

    // Стенд: один обязательный вопрос.
    await page.evaluate(() => {
      const CL = window.AsgardAnalysisChecklist;
      const tpl = [{ id: 'q1', text: 'Бюджет уже есть?', kind: 'question', required: true }];
      const host = document.getElementById('host');
      host.innerHTML = CL.html(tpl, {}, [], {});
      CL.bind(host);
    });

    // 1. Печатаем обычный ответ.
    await page.fill('[data-cl-id="q1"]', 'Звонил, бюджет 4,2 млн с НДС');
    await page.waitForTimeout(60);

    const afterTyping = await page.evaluate(() => {
      const item = document.querySelector('[data-cl-item="q1"]');
      const wrap = item.querySelector('.rp-cl-reason-wrap');
      const badge = item.querySelector('.rp-cl-src');
      const payload = window.AsgardAnalysisChecklist.collect(document.getElementById('host'));
      return {
        badge: badge ? badge.textContent : null,
        badgeClass: badge ? badge.className : null,
        reasonHidden: !!(wrap && wrap.hidden),
        answerIsString: typeof payload.answers.q1,
        answerValue: payload.answers.q1,
        missing: payload.missing.length,
        needReasonItems: payload.missing.filter((m) => m.need_reason).length
      };
    });

    check('1 набранный ответ → бейдж «заполнил РП», причина скрыта',
      afterTyping.badge === 'заполнил РП' && /is-rp/.test(afterTyping.badgeClass) && afterTyping.reasonHidden,
      'бейдж="' + afterTyping.badge + '", причина скрыта=' + afterTyping.reasonHidden);

    check('2 collect() отдаёт строку, а не rp_manual-объект',
      afterTyping.answerIsString === 'string' && afterTyping.answerValue === 'Звонил, бюджет 4,2 млн с НДС',
      'typeof=' + afterTyping.answerIsString + ', значение="' + afterTyping.answerValue + '"');

    check('3 обычный ответ НЕ требует причины (missing=0) — это и был баг',
      afterTyping.missing === 0 && afterTyping.needReasonItems === 0,
      'missing=' + afterTyping.missing + ', need_reason=' + afterTyping.needReasonItems);

    // 4. Снимаем пункт без ответа.
    await page.fill('[data-cl-id="q1"]', '');
    await page.click('[data-cl-noreason="q1"]');
    await page.waitForTimeout(60);

    const afterNoAnswer = await page.evaluate(() => {
      const item = document.querySelector('[data-cl-item="q1"]');
      const wrap = item.querySelector('.rp-cl-reason-wrap');
      const badge = item.querySelector('.rp-cl-src');
      const payload = window.AsgardAnalysisChecklist.collect(document.getElementById('host'));
      return {
        badge: badge ? badge.textContent : null,
        reasonVisible: !!(wrap && !wrap.hidden),
        isDone: item.classList.contains('is-done'),
        isNoAnswer: item.dataset.clNoanswer === '1',
        missing: payload.missing.length,
        needReason: payload.missing.some((m) => m.need_reason),
        source: payload.answers.q1 && payload.answers.q1.source
      };
    });

    check('4 «Закрыть без ответа» → причина видна, пункт закрыт',
      afterNoAnswer.badge === 'закрыто без ответа' && afterNoAnswer.reasonVisible
      && afterNoAnswer.isDone && afterNoAnswer.isNoAnswer && afterNoAnswer.source === 'rp_manual',
      'бейдж="' + afterNoAnswer.badge + '", причина видна=' + afterNoAnswer.reasonVisible
      + ', source=' + afterNoAnswer.source);

    check('5 снято без ответа и без причины → в missing с need_reason',
      afterNoAnswer.missing === 1 && afterNoAnswer.needReason === true,
      'missing=' + afterNoAnswer.missing + ', need_reason=' + afterNoAnswer.needReason);

    // 6. Выбираем причину.
    await page.selectOption('[data-cl-reason-sel="q1"]', 'не наше — работы/материала нет в тендере');
    await page.waitForTimeout(60);

    const afterReason = await page.evaluate(() => {
      const payload = window.AsgardAnalysisChecklist.collect(document.getElementById('host'));
      const a = payload.answers.q1;
      return {
        missing: payload.missing.length,
        source: a && a.source,
        reason: a && a.reason,
        value: a && a.value
      };
    });

    check('6 причина выбрана → missing=0, ответ rp_manual+reason',
      afterReason.missing === 0 && afterReason.source === 'rp_manual'
      && afterReason.reason === 'не наше — работы/материала нет в тендере',
      'missing=' + afterReason.missing + ', source=' + afterReason.source
      + ', reason="' + afterReason.reason + '"');

    // 7. Возвращаем ответ.
    await page.click('[data-cl-noreason-cancel="q1"]');
    await page.waitForTimeout(60);

    const afterCancel = await page.evaluate(() => {
      const item = document.querySelector('[data-cl-item="q1"]');
      const wrap = item.querySelector('.rp-cl-reason-wrap');
      const payload = window.AsgardAnalysisChecklist.collect(document.getElementById('host'));
      return {
        reasonHidden: !!(wrap && wrap.hidden),
        isNoAnswer: item.dataset.clNoanswer === '1',
        answers: Object.keys(payload.answers).length
      };
    });

    check('7 «Вернуть ответ» → пометка снята, причина скрыта',
      afterCancel.reasonHidden && !afterCancel.isNoAnswer && afterCancel.answers === 0,
      'причина скрыта=' + afterCancel.reasonHidden + ', пометка=' + afterCancel.isNoAnswer
      + ', ответов=' + afterCancel.answers);

    check('8 в консоли нет ошибок страницы', pageErrors.length === 0, pageErrors.join(' | ') || 'чисто');
  } catch (e) {
    check('сценарий выполнен', false, e && e.message ? e.message : String(e));
  } finally {
    await browser.close();
  }

  console.log('');
  if (failed) {
    console.log(C.red + `ИТОГ: FAIL — ${failed} из ${total} проверок провалено` + C.off);
    process.exit(1);
  }
  console.log(C.green + `ИТОГ: OK — ${total}/${total} проверок чек-листа пройдено` + C.off);
})();

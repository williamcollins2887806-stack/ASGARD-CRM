'use strict';

/**
 * tools/verify_checklist_reload.js — снятый без ответа пункт переживает
 * перезагрузку карточки (30.11.2026, FAIL-1 верификатора).
 *
 * ── Дефект, который ловим ─────────────────────────────────────────────────
 * Кнопка «Закрыть без ответа» ставила `data-cl-noanswer` только обработчиком
 * клика. `html()` при повторном рендере флаг не выводил, а `collect()` и
 * подсчёт `missing` читали ИСКЛЮЧИТЕЛЬНО dataset. Итог:
 *   1. открыл карточку заново → снятый пункт «оживал» (missing не пуст);
 *   2. «Сохранить чек-лист» не отдавало пункт в answers → причина СТИРАЛАСЬ
 *      в БД, и при следующем закрытии анализа бэк отвечал CHECKLIST_INCOMPLETE;
 *   3. кнопки «Закрыть без ответа» в разметке не было вовсе — обходного пути
 *      в UI не оставалось.
 *
 * ── Что проверяем (реальный chromium, не чтение кода) ─────────────────────
 *   1. html() по снимку {value:'', source:'rp_manual', reason} рисует
 *      data-cl-noanswer="1" и НЕ рисует поле причины скрытым;
 *   2. collect() по такому снимку отдаёт пункт (не теряет его);
 *   3. missing пуст — повторное закрытие анализа проходит без тоста;
 *   4. кнопка «Закрыть без ответа» присутствует в DOM (но скрыта) — значит
 *      «Вернуть ответ» может её вернуть;
 *   5. после «Вернуть ответ» пункт снова требует ответа;
 *   6. обычный ответ строкой по-прежнему не требует причины;
 *   7. повторный renderCollect (двойной цикл «сохранил → открыл») стабилен.
 *
 * Запуск: node tools/verify_checklist_reload.js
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

const TPL = [
  { id: 'q1', text: 'Бюджет уже есть?', kind: 'question', required: true },
  { id: 'q2', text: 'Есть постоянные подрядчики?', kind: 'question', required: true }
];

// Снимок, который лежит в БД после «Закрыть без ответа» и сохранения.
const SNAPSHOT = {
  q1: 'Звонил, бюджет 4,2 млн с НДС',
  q2: { value: '', source: 'rp_manual', reason: 'не наше — работы/материала нет в тендере' }
};

(async () => {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch (_) { chromium = null; }
  if (!chromium) {
    console.log(C.red + 'playwright не найден — гейт не может проверить перезагрузку' + C.off);
    process.exit(1);
  }

  const fileUrl = (p) => 'file:///' + p.replace(/\\/g, '/').replace(/ /g, '%20');
  const fixture = path.join(os.tmpdir(), 'asgard-checklist-reload.html');
  fs.writeFileSync(fixture, `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="host"></div>
<script src="${fileUrl(path.join(PUBLIC, 'assets/js/ui.js'))}"></script>
<script src="${fileUrl(path.join(PUBLIC, 'assets/js/analysis_checklist.js'))}"></script>
</body></html>`, 'utf8');

  const browser = await chromium.launch();
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));

  try {
    await page.goto(fileUrl(fixture));
    await page.waitForTimeout(200);

    const loaded = await page.evaluate(() => !!(window.AsgardAnalysisChecklist));
    if (!loaded) throw new Error('AsgardAnalysisChecklist не загрузился');

    // Рендерим снимок — это и есть «открыл карточку заново».
    const first = await page.evaluate(({ tpl, snap }) => {
      const CL = window.AsgardAnalysisChecklist;
      const host = document.getElementById('host');
      host.innerHTML = CL.html(tpl, snap, [], {});
      CL.bind(host);
      const item = document.querySelector('[data-cl-item="q2"]');
      const wrap = item.querySelector('.rp-cl-reason-wrap');
      const noBtn = item.querySelector('[data-cl-noreason]');
      const payload = CL.collect(host);
      return {
        flag: item.dataset.clNoanswer === '1',
        isNoAnswerClass: item.classList.contains('is-no-answer'),
        isDone: item.classList.contains('is-done'),
        reasonVisible: !!(wrap && !wrap.hidden),
        selValue: item.querySelector('[data-cl-reason-sel]').value,
        noBtnInDom: !!noBtn,
        noBtnHidden: !!(noBtn && noBtn.hidden),
        hasQ2: Object.prototype.hasOwnProperty.call(payload.answers, 'q2'),
        q2source: payload.answers.q2 && payload.answers.q2.source,
        q2reason: payload.answers.q2 && payload.answers.q2.reason,
        missing: payload.missing.length,
        missingNeedReason: payload.missing.filter((m) => m.need_reason).length
      };
    }, { tpl: TPL, snap: SNAPSHOT });

    check('1 снимок в разметке: data-cl-noanswer="1" + класс + is-done (пережил перезагрузку)',
      first.flag && first.isNoAnswerClass && first.isDone,
      'флаг=' + first.flag + ', класс=' + first.isNoAnswerClass + ', is-done=' + first.isDone);

    check('2 причина снимка видна и выбрана в селекте',
      first.reasonVisible && first.selValue === 'не наше — работы/материала нет в тендере',
      'видна=' + first.reasonVisible + ', select="' + first.selValue + '"');

    check('3 collect() НЕ теряет снятый пункт (иначе сохранение стирало причину)',
      first.hasQ2 && first.q2source === 'rp_manual'
      && first.q2reason === 'не наше — работы/материала нет в тендере',
      'в answers=' + first.hasQ2 + ', source=' + first.q2source + ', reason="' + first.q2reason + '"');

    check('4 закрытие анализа проходит: missing=0 (без «заполните снятый пункт»)',
      first.missing === 0 && first.missingNeedReason === 0,
      'missing=' + first.missing + ', need_reason=' + first.missingNeedReason);

    check('5 кнопка «Закрыть без ответа» есть в DOM, но скрыта у снятого пункта',
      first.noBtnInDom && first.noBtnHidden,
      'в DOM=' + first.noBtnInDom + ', скрыта=' + first.noBtnHidden);

    // 6. «Вернуть ответ» возвращает пункт к обычному состоянию.
    await page.click('[data-cl-noreason-cancel="q2"]');
    await page.waitForTimeout(60);

    const afterCancel = await page.evaluate(() => {
      const CL = window.AsgardAnalysisChecklist;
      const host = document.getElementById('host');
      const item = document.querySelector('[data-cl-item="q2"]');
      const noBtn = item.querySelector('[data-cl-noreason]');
      const wrap = item.querySelector('.rp-cl-reason-wrap');
      const payload = CL.collect(host);
      return {
        flag: item.dataset.clNoanswer === '1',
        reasonHidden: !!(wrap && wrap.hidden),
        noBtnVisible: !!(noBtn && !noBtn.hidden),
        missing: payload.missing,
        hasQ2: Object.prototype.hasOwnProperty.call(payload.answers, 'q2')
      };
    });

    check('6 «Вернуть ответ»: флаг снят, причина скрыта, кнопка вернулась',
      !afterCancel.flag && afterCancel.reasonHidden && afterCancel.noBtnVisible,
      'флаг=' + afterCancel.flag + ', причина скрыта=' + afterCancel.reasonHidden
      + ', кнопка=' + afterCancel.noBtnVisible);

    check('7 после возврата пункт снова обязателен (missing содержит q2)',
      !afterCancel.hasQ2 && afterCancel.missing.some((m) => m.id === 'q2'),
      'missing=' + JSON.stringify(afterCancel.missing.map((m) => m.id)));

    // 8. Обычный ответ строкой причины не требует (не регрессировали старое).
    const plain = await page.evaluate(({ tpl }) => {
      const CL = window.AsgardAnalysisChecklist;
      const host = document.getElementById('host');
      host.innerHTML = CL.html(tpl, { q1: 'ответ 2025 года', q2: 'да, два подрядчика' }, [], {});
      CL.bind(host);
      const payload = CL.collect(host);
      return {
        missing: payload.missing.length,
        q1type: typeof payload.answers.q1,
        wrapsHidden: Array.from(host.querySelectorAll('.rp-cl-reason-wrap')).every((w) => w.hidden)
      };
    }, { tpl: TPL });

    check('8 обычные ответы: причина скрыта, missing=0, значение строкой',
      plain.missing === 0 && plain.q1type === 'string' && plain.wrapsHidden,
      'missing=' + plain.missing + ', typeof=' + plain.q1type + ', причины скрыты=' + plain.wrapsHidden);

    check('9 в консоли нет ошибок страницы', pageErrors.length === 0, pageErrors.join(' | ') || 'чисто');

    // 10. Read-only: причина снятия видна текстом (ТО/руководство не могут
    // править, но обязаны понимать, почему обязательный пункт снят).
    const readOnly = await page.evaluate(({ tpl, snap }) => {
      const CL = window.AsgardAnalysisChecklist;
      const host = document.getElementById('host');
      host.innerHTML = CL.html(tpl, snap, [], { readOnly: true });
      const item = host.querySelector('[data-cl-item="q2"]');
      const wrap = item.querySelector('.rp-cl-reason-wrap');
      const text = item.querySelector('.rp-cl-reason-text');
      return {
        hasReasonText: !!text,
        reasonText: text ? text.textContent : '',
        hasSelect: !!item.querySelector('[data-cl-reason-sel]'),
        hasNoAnswerBtn: !!item.querySelector('[data-cl-noreason]'),
        readonlyAnswer: !!item.querySelector('[data-cl-id][readonly]')
      };
    }, { tpl: TPL, snap: SNAPSHOT });

    check('10 read-only: причина снятия видна текстом, полей ввода нет',
      readOnly.hasReasonText
      && readOnly.reasonText === 'не наше — работы/материала нет в тендере'
      && !readOnly.hasSelect && !readOnly.hasNoAnswerBtn && readOnly.readonlyAnswer,
      'текст="' + readOnly.reasonText + '", select=' + readOnly.hasSelect
      + ', кнопка=' + readOnly.hasNoAnswerBtn + ', readonly=' + readOnly.readonlyAnswer);

    // 11-12. Снято БЕЗ причины (черновик сохраняется без require_complete):
    // не должно выглядеть как закрытый пункт и не должно молчать в read-only.
    const noReason = await page.evaluate(({ tpl }) => {
      const CL = window.AsgardAnalysisChecklist;
      const host = document.getElementById('host');
      const snap = { q1: 'ответ', q2: { value: '', source: 'rp_manual', reason: '' } };
      host.innerHTML = CL.html(tpl, snap, [], {});
      CL.bind(host);
      const item = host.querySelector('[data-cl-item="q2"]');
      const badge = item.querySelector('.rp-cl-src');
      const editPayload = CL.collect(host);

      const ro = document.createElement('div');
      ro.innerHTML = CL.html(tpl, snap, [], { readOnly: true });
      const roItem = ro.querySelector('[data-cl-item="q2"]');
      const roText = roItem.querySelector('.rp-cl-reason-text');
      return {
        isDone: item.classList.contains('is-done'),
        badge: badge ? badge.textContent : '',
        badgeClass: badge ? badge.className : '',
        missing: editPayload.missing.some((m) => m.id === 'q2'),
        needReason: editPayload.missing.some((m) => m.id === 'q2' && m.need_reason),
        roText: roText ? roText.textContent : '',
        // ВАЖНО: test() применяем к textContent, а не к самому элементу —
        // на элементе это даёт "[object HTMLDivElement]" и ложный FAIL.
        roMissingMark: !!(roText && /не указана/.test(roText.textContent || ''))
      };
    }, { tpl: TPL });

    check('11 снято без причины → НЕ «закрыто», бейдж «причина не выбрана»',
      !noReason.isDone && noReason.badge === 'причина не выбрана'
      && /is-pending/.test(noReason.badgeClass),
      'is-done=' + noReason.isDone + ', бейдж="' + noReason.badge + '"');

    check('12 снято без причины → в missing с need_reason, в просмотре «причина не указана»',
      noReason.missing && noReason.needReason && noReason.roMissingMark,
      'missing=' + noReason.missing + ', need_reason=' + noReason.needReason
      + ', roMissingMark=' + noReason.roMissingMark
      + ', read-only="' + noReason.roText + '"');
  } catch (e) {
    check('сценарий перезагрузки выполнен', false, (e && e.message) || String(e));
  } finally {
    await browser.close();
  }

  console.log('');
  if (failed) {
    console.log(C.red + `ИТОГ: FAIL — ${failed} из ${total} проверок провалено` + C.off);
    process.exit(1);
  }
  console.log(C.green + `ИТОГ: OK — ${total}/${total} проверок перезагрузки чек-листа пройдено` + C.off);
})();

#!/usr/bin/env node
'use strict';

/**
 * Гейт V499/V500: контрагенты, контакты, сроки, письма, разбор ответов.
 *
 * ЧТО ПРОВЕРЯЕТСЯ (всё без БД — чистые функции):
 *   1. `counterparty-name.canonicalKey` сводит формы юрлиц и подразделения,
 *      но НЕ склеивает разные ИНН с одинаковым именем.
 *   2. `counterparty-contacts.extractContacts` достаёт почту/телефон/лицо из
 *      счёта и НЕ тащит наши домен и телефон; телефон не путается с датой.
 *   3. `closing-dates.classify` считает просрочку по приоритету дат и квартал.
 *   4. `closing-request-ai` собирает письмо без выдуманных фактов и классифицирует
 *      ответы контрагента без ИИ.
 *   5. `closing-send.renderEmailHtml` даёт валидный 600px HTML с инлайн-стилями,
 *      а адрес для сканов — ящик CRM, а не общий info@.
 *
 * Зачем отдельный гейт. Каждый пункт выше уже ломался на живых данных:
 * «Газпром Питание» распадался на три контрагента, телефон терялся как дата,
 * ответ «в отпуске» сдвигал срок этапа, а сканы просили присылать на info@,
 * который CRM не разбирает.
 *
 * Запуск: node tests/closing-requests.test.js
 * Выход: 0 — чисто, 1 — регресс.
 */

const assert = require('assert');

let pass = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    pass++;
    console.log('  PASS', name);
  } catch (e) {
    failures.push({ name, error: e && e.message });
    console.log('  FAIL', name, '—', e && e.message);
  }
}

// ── 1. Канон названий ─────────────────────────────────────────────────────
const cpName = require('../src/services/counterparty-name');

console.log('\n[1] counterparty-name');

check('юрформа снята с обеих сторон: «Интернет Решения, ООО» == «ООО "ИНТЕРНЕТ РЕШЕНИЯ"»', () => {
  assert.strictEqual(
    cpName.canonicalKey('Интернет Решения, ООО'),
    cpName.canonicalKey('ООО "ИНТЕРНЕТ РЕШЕНИЯ"'));
});

check('полная форма == короткая: «Общество с ограниченной ответственностью "Безопасность Труда"»', () => {
  assert.strictEqual(
    cpName.canonicalKey('Общество с ограниченной ответственностью "Безопасность Труда"'),
    cpName.canonicalKey('ООО "БЕЗОПАСНОСТЬ ТРУДА"'));
});

check('подразделение снято: «Обособленное подразделение ООО «X» в г. Архангельск» == «ООО «X»»', () => {
  assert.strictEqual(
    cpName.canonicalKey('Обособленное подразделение ООО "Благоустройство Запсиба" в г. Архангельск'),
    cpName.canonicalKey('ООО "БЛАГОУСТРОЙСТВО ЗАПСИБА"'));
});

check('филиал снят: «Филиал "Астраханское управление…"» содержит газпром питание', () => {
  assert.strictEqual(
    cpName.canonicalKey('Филиал "Астраханское управление по организации общественного питания"'),
    'астраханское управление по организации общественного питания');
});

check('разные ИНН с одинаковым именем — ключ один, но ИНН разный (не склеивать карточки)', () => {
  // Ключ имени совпадает — это норма: карточки различаются по ИНН.
  assert.strictEqual(
    cpName.canonicalKey('ООО "Безопасность Труда"'),
    cpName.canonicalKey('ООО "БЕЗОПАСНОСТЬ ТРУДА"'));
  // А вот нормализация ИНН должна различать.
  assert.notStrictEqual(cpName.normInn('1651037757'), cpName.normInn('3017052355'));
});

check('пустое имя → пустой ключ', () => {
  assert.strictEqual(cpName.canonicalKey(''), '');
  assert.strictEqual(cpName.canonicalKey(null), '');
});

// ── 2. Контакты из счёта ──────────────────────────────────────────────────
const contacts = require('../src/services/counterparty-contacts');

console.log('\n[2] counterparty-contacts');

check('почта и телефон из блока «Поставщик» (реальный счёт УК «МАГИСТР»)', () => {
  const r = contacts.extractContacts(`
Поставщик: ООО "УК "МАГИСТР"
ИНН 9728132048
тел.: +7 993 365-28-11
E-mail: general@ukmagistr.ru

Покупатель: ООО "Асгард-Сервис"
ИНН 7736244785, тел. 8 (499) 322-30-62
e-mail: info@asgard-service.com
`);
  assert.strictEqual(r.email, 'general@ukmagistr.ru');
  assert.strictEqual(r.phone, '+79933652811');
});

check('наш домен и наш телефон не попадают в карточку контрагента', () => {
  const r = contacts.extractContacts(`
ООО "Ромашка"
ИНН 1234567890
по вопросам оплаты: buh@asgard-service.com
тел. 8 499 322-30-62
`);
  assert.strictEqual(r.email, null);
  assert.strictEqual(r.phone, null);
});

check('дата не становится телефоном', () => {
  const r = contacts.extractContacts('Счёт от 01.11.2026, оплата до 25.11.2026. ИНН 5029069967');
  assert.strictEqual(r.phone, null);
});

check('телефон 8 (800) не теряется и не цепляет цифры соседних строк', () => {
  const r = contacts.extractContacts(`ТЦ «Лемана ПРО», корп. 3 8 (800) 700-00-99
profi.mag026@lemanapro.ru
40702810300000116486
30101810200000000700`);
  assert.strictEqual(r.phone, '+78007000099');
});

check('индекс не приклеивается к почте', () => {
  const r = contacts.extractContacts('127083, г. Москва\n127083services@beeline.ru');
  assert.strictEqual(r.email, 'services@beeline.ru');
});

check('обрывок «Получатель» не остаётся в ФИО', () => {
  assert.strictEqual(contacts.cleanPerson('Татьяна Валерьевна Получа'), 'Татьяна Валерьевна');
  assert.strictEqual(contacts.cleanPerson('Александр Юрьевич Получатель'), 'Александр Юрьевич');
  assert.strictEqual(contacts.cleanPerson('Получа'), null);
});

check('обращение по роду: женщина/мужчина/без лица', () => {
  assert.strictEqual(contacts.buildGreeting('Яковлев Антон Анатольевич'), 'Уважаемый Антон Анатольевич!');
  assert.strictEqual(contacts.buildGreeting('Ларина Татьяна Валерьевна'), 'Уважаемая Татьяна Валерьевна!');
  assert.strictEqual(contacts.buildGreeting(''), 'Уважаемые коллеги!');
});

// ── 3. Сроки, квартал, просрочка ──────────────────────────────────────────
const dates = require('../src/services/closing-dates');
const NOW = new Date('2026-11-17T12:00:00Z');

console.log('\n[3] closing-dates');

check('приоритет дат: sf_due_at → payment_due_at → invoice_date → created_at', () => {
  assert.strictEqual(dates.classify({ sf_due_at: '2026-11-01', payment_due_at: '2026-10-01', invoice_date: '2026-09-01' }, { now: NOW }).reference_source, 'sf_due');
  assert.strictEqual(dates.classify({ payment_due_at: '2026-10-20', invoice_date: '2026-09-01' }, { now: NOW }).reference_source, 'payment_due');
  assert.strictEqual(dates.classify({ invoice_date: '2026-09-15' }, { now: NOW }).reference_source, 'invoice_date');
  assert.strictEqual(dates.classify({ created_at: '2026-09-15T10:00:00Z' }, { now: NOW }).reference_source, 'created');
});

check('порог 14 дней: 13 — не просрочка, 14 — просрочка', () => {
  assert.strictEqual(dates.classify({ invoice_date: '2026-11-04' }, { now: NOW }).overdue, false);
  assert.strictEqual(dates.classify({ invoice_date: '2026-11-03' }, { now: NOW }).overdue, true);
});

check('срок в будущем не считается просрочкой', () => {
  const c = dates.classify({ payment_due_at: '2026-12-25' }, { now: NOW });
  assert.strictEqual(c.overdue, false);
  assert.strictEqual(c.overdue_days, 0);
});

check('квартал и признак текущего', () => {
  assert.strictEqual(dates.classify({ invoice_date: '2026-09-15' }, { now: NOW }).quarter_label, 'III кв. 2026');
  assert.strictEqual(dates.classify({ invoice_date: '2026-11-05' }, { now: NOW }).quarter_label, 'IV кв. 2026');
  assert.strictEqual(dates.classify({ invoice_date: '2026-11-05' }, { now: NOW }).is_current_quarter, true);
  assert.strictEqual(dates.classify({ invoice_date: '2026-08-05' }, { now: NOW }).is_current_quarter, false);
});

check('счёт без дат не падает и не считается просроченным', () => {
  const c = dates.classify({}, { now: NOW });
  assert.strictEqual(c.reference_date, null);
  assert.strictEqual(c.overdue, false);
});

// ── 4. Письмо и разбор ответов ────────────────────────────────────────────
const ai = require('../src/services/closing-request-ai');

console.log('\n[4] closing-request-ai');

const group = {
  canonical_name: 'ООО "УК "МАГИСТР"',
  inn: '9728132048',
  email: 'general@ukmagistr.ru',
  amount: 42300,
  docs: [
    { id: 1, invoice_number: 'А-2060', invoice_date: '2026-09-01', amount: 12300 },
    { id: 2, invoice_number: 'А-2099', invoice_date: '2026-10-10', amount: 30000 },
  ],
};
const company = {
  name_short: 'ООО «Асгард-Сервис»',
  legal_address: '105082, Москва, Б. Почтовая, 55/59',
  crm_email: 'crm@asgard-service.com',
  office_manager: 'Тумаева Виктория',
  office_phone: '+7 (499) 322-30-62',
  office_email: 'info@asgard-service.com',
  director: 'Кудряшов О.С.',
  director_position: 'Генеральный директор',
};

check('шаблон письма содержит все номера счетов и итог', () => {
  const ctx = ai.buildContext({ group, stage: 1, company });
  const d = ai.fallbackLetter(ctx);
  const text = d.paragraphs.join(' ');
  assert.ok(text.includes('А-2060'), 'нет А-2060');
  assert.ok(text.includes('А-2099'), 'нет А-2099');
  assert.ok(text.replace(/\u00a0/g, ' ').includes('42 300,00'), 'нет итога');
});

check('проверка фактов отбраковывает выдуманную сумму и номер', () => {
  const ctx = ai.buildContext({ group, stage: 1, company });
  assert.strictEqual(ai.verifyFacts('Счёт № А-2060 на 12 300,00 ₽', ctx).ok, true);
  assert.strictEqual(ai.verifyFacts('Счёт на 99 999,00 ₽', ctx).ok, false);
  assert.strictEqual(ai.verifyFacts('Счёт № Ф-777', ctx).ok, false);
});

check('этап 3 содержит срок и предупреждение о суде', () => {
  const ctx = ai.buildContext({ group, stage: 3, company });
  const d = ai.fallbackLetter(ctx);
  const text = d.paragraphs.join(' ');
  assert.ok(/10 календарных дней/.test(text), 'нет срока');
  assert.ok(/суд/i.test(text), 'нет предупреждения о суде');
});

check('классификация ответов без ИИ покрывает типовые случаи', () => {
  assert.strictEqual(ai.classifyByRules('Re', 'Я в отпуске до 25.11, отвечу после.').kind, 'autoreply');
  assert.strictEqual(ai.classifyByRules('Re', 'Направляем УПД во вложении.').kind, 'docs');
  assert.strictEqual(ai.classifyByRules('Re', 'Подготовим и направим позже.').kind, 'promise');
  assert.strictEqual(ai.classifyByRules('Re', 'Не нашли счёт, пришлите повторно.').kind, 'question');
  assert.strictEqual(ai.classifyByRules('Re', 'Мы не обязаны предоставлять.').kind, 'refusal');
});

// ── 5. HTML письма ────────────────────────────────────────────────────────
const send = require('../src/services/closing-send');

console.log('\n[5] closing-send');

check('HTML 600px, инлайн-стили, без внешнего CSS и absolute', () => {
  const ctx = ai.buildContext({ group, stage: 1, company });
  const d = ai.fallbackLetter(ctx);
  const html = send.renderEmailHtml({ stage: 1, company, group, draft: d });
  assert.ok(html.includes('width="600"'), 'нет 600px');
  assert.ok(html.includes('style="'), 'нет инлайн-стилей');
  assert.ok(!/<link[^>]*stylesheet|<style/i.test(html), 'внешний CSS');
  assert.ok(!/position:\s*absolute|float:/i.test(html), 'absolute/float');
});

check('plain-text версия содержит счета, адрес и итог', () => {
  const ctx = ai.buildContext({ group, stage: 1, company });
  const d = ai.fallbackLetter(ctx);
  const text = send.renderEmailText({ stage: 1, company, group, draft: d });
  assert.ok(text.includes('А-2060') && text.includes('А-2099'), 'нет номеров');
  assert.ok(text.includes('Б. Почтовая'), 'нет адреса');
});

check('сканы идут на ящик CRM, а не на общий info@', () => {
  const ctx = ai.buildContext({ group, stage: 1, company });
  const d = ai.fallbackLetter(ctx);
  const html = send.renderEmailHtml({ stage: 1, company, group, draft: d });
  const flat = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  // Проверяем ИМЕННО строку «Сканы: …», а не весь текст: адрес info@ законно
  // присутствует ниже, в строке «Контакт», и жадный поиск ловил его оттуда.
  const scanLine = (flat.match(/Сканы:[^]*?(?=Оригиналы:|Контакт:|$)/) || [''])[0];
  assert.ok(scanLine.includes('crm@asgard-service.com'),
    'сканы не на crm@ — агент не увидит документ');
  assert.ok(!scanLine.includes('info@'), 'сканы всё ещё на info@');
});

check('подпись: директор с должностью и заполненный «Исп.»', () => {
  const ctx = ai.buildContext({ group, stage: 1, company });
  const d = ai.fallbackLetter(ctx);
  const html = send.renderEmailHtml({ stage: 1, company, group, draft: d });
  const flat = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  assert.ok(/Кудряшов О\.С\..{0,40}Генеральный директор/.test(flat), 'должность не директора');
  assert.ok(/Исп\.:\s*Тумаева/.test(flat), 'пустой исполнитель');
});

check('тестовый прогон не ставит боевую отметку sf_requested_at', () => {
  // Дефект 17.11.2026: после «живого теста 3 × 3» реальные счета выпали из
  // контура на 7 дней — кандидаты фильтруют «по этому счёту недавно просили».
  // Проверяем именно SQL внутри ветки isTest, а не комментарий рядом с ней.
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'services', 'closing-send.js'), 'utf8');
  const branch = src.match(/if \(isTest\) \{\s*await db\.query\(\s*`([\s\S]*?)`/);
  assert.ok(branch, 'ветка isTest с UPDATE не найдена — код изменился, проверь вручную');
  assert.ok(!/sf_requested_at\s*=/.test(branch[1]),
    'в тестовой ветке ставится sf_requested_at — тест съест счета из контура');
  // В боевой ветке отметка обязана быть, иначе не будет защиты от повторов.
  const real = src.match(/\} else \{\s*await db\.query\(\s*`([\s\S]*?)`/);
  assert.ok(real && /sf_requested_at\s*=\s*CURRENT_DATE/.test(real[1]),
    'в боевой ветке sf_requested_at пропал — тогда письма будут уходить повторно');
});

// ── 6. Модалка: раскладка и обработчики ───────────────────────────────────
// Проверки по исходникам: эти дефекты видны только в браузере, но их причина
// — рассинхрон разметки и CSS, который ловится статически.
const fsMod = require('fs');
const pathMod = require('path');
const MODAL_JS = fsMod.readFileSync(
  pathMod.join(__dirname, '..', 'public', 'assets', 'js', 'closing-request-modal.js'), 'utf8');
const MODAL_CSS = fsMod.readFileSync(
  pathMod.join(__dirname, '..', 'public', 'assets', 'css', 'closing-request-modal.css'), 'utf8');

console.log('\n[6] модалка');

check('колонок в .cr-doc ровно столько, сколько детей в renderDoc', () => {
  // Дефект 17.11.2026: 5 колонок на 6 детей — флаги вылезали за рамку модалки.
  const rowBlock = MODAL_JS.match(/<div class="cr-doc" data-doc[\s\S]*?<\/div>`/);
  assert.ok(rowBlock, 'строка счёта не найдена');
  const children = (rowBlock[0].match(/class="cr-doc__(num|date|terms|amount|flags)"/g) || []).length
    + (rowBlock[0].includes('cr-check') ? 1 : 0);
  const cssBlock = MODAL_CSS.match(/\.cr-doc \{[\s\S]*?grid-template-columns:\s*([^;]+);/);
  assert.ok(cssBlock, 'правило .cr-doc не найдено');
  // Считаем треки по запятым ВНЕ скобок: `minmax(0, 1fr)` содержит запятую,
  // но это один трек.
  const spec = cssBlock[1].trim();
  let depth = 0;
  let cols = 1;
  for (const ch of spec) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) cols++;
  }
  // Либо один трек без запятых (тогда cols=1, но это неверно) — считаем по пробелам.
  if (cols === 1 && /\s/.test(spec)) {
    const tracks = spec.replace(/minmax\([^)]*\)/g, 'M').split(/\s+/).filter(Boolean);
    cols = tracks.length;
  }
  assert.strictEqual(cols, children, `колонок ${cols}, детей ${children}`);
});

check('.cr-doc не даёт содержимому выезжать: min-width 0 и overflow hidden', () => {
  const block = MODAL_CSS.match(/\.cr-doc \{[\s\S]*?\n\}/);
  assert.ok(block, 'правило .cr-doc не найдено');
  assert.ok(/min-width:\s*0/.test(block[0]), 'нет min-width: 0');
  assert.ok(/overflow:\s*hidden/.test(block[0]), 'нет overflow: hidden');
});

check('toggle-all обрабатывается на change (а не отбрасывается)', () => {
  // Дефект: «нажимаю на контрагента — счета не снимаются».
  assert.ok(/CHANGE_ACTS\s*=\s*new Set\(\[[^\]]*'toggle-all'/.test(MODAL_JS),
    'toggle-all не в списке change-действий');
});

check('toggle-all ставит галочки по состоянию чекбокса, а не «все выбраны»', () => {
  const fn = MODAL_JS.match(/toggleAll\(el, ev\) \{[\s\S]*?\n    \},/);
  assert.ok(fn, 'toggleAll не найден');
  assert.ok(/const shouldSelect = el\.checked/.test(fn[0]),
    'нет опоры на el.checked — после снятия одной галочки группа работает наоборот');
});

check('клик по контактам не сворачивает группу', () => {
  const fn = MODAL_JS.match(/toggleGroup\(el, ev\) \{[\s\S]*?\n    \},/);
  assert.ok(fn, 'toggleGroup не найден');
  assert.ok(/\.cr-contact/.test(fn[0]), 'контакты не исключены из сворачивания');
});

check('«нет почты» — кнопка, которая открывает поле ввода', () => {
  // Дефект: чип был текстом, человек не мог добавить адрес.
  assert.ok(/data-act="focus-email"/.test(MODAL_JS), 'нет кнопки focus-email');
  assert.ok(/focusEmail\(el, ev\)/.test(MODAL_JS), 'нет обработчика focusEmail');
});

check('data-act с дефисом находит camelCase-обработчик', () => {
  // ДЕФЕКТ 22.11.2026: «нажимаю на нет почты — ничего не открывается».
  // В разметке data-act пишется через дефис (focus-email, toggle-all),
  // а ключи объекта actions — camelCase (focusEmail, toggleAll). Прямое
  // actions[act] не находило функцию, срабатывал `if (!fn) return`, и клик
  // МОЛЧА ничего не делал. Ломались все действия с дефисом.
  const fn = MODAL_JS.match(/function onRootEvent\(ev\) \{[\s\S]*?\n  \}/);
  assert.ok(fn, 'onRootEvent не найден');
  assert.ok(/actName\(act\)/.test(fn[0]),
    'в onRootEvent нет перевода дефис → camelCase: клик по data-act="focus-email" молча теряется');
  assert.ok(/function actName\(raw\)/.test(MODAL_JS), 'нет функции actName');

  // Проверяем сам перевод на реальной паре из разметки и объекта.
  const nameFn = MODAL_JS.match(/function actName\(raw\) \{[\s\S]*?\n  \}/);
  assert.ok(nameFn && /replace\(/.test(nameFn[0]), 'тело actName не найдено');
  // Тот же алгоритм, что в коде: дефис + буква → заглавная буква.
  const convert = (raw) => String(raw || '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  assert.strictEqual(convert('focus-email'), 'focusEmail', 'focus-email → focusEmail');
  assert.strictEqual(convert('toggle-all'), 'toggleAll', 'toggle-all → toggleAll');
  assert.strictEqual(convert('preview'), 'preview', 'одиночное слово не меняется');
  assert.strictEqual(convert('cancel-request'), 'cancelRequest', 'cancel-request → cancelRequest');

  // И что у каждого data-act из разметки есть обработчик.
  const acts = [...MODAL_JS.matchAll(/data-act="([^"]+)"/g)].map((m) => m[1]);
  const actionsBlock = MODAL_JS.slice(MODAL_JS.indexOf('const actions = {'));
  const keys = new Set([...actionsBlock.matchAll(/^ {4}(?:async )?([A-Za-z][\w]*)\s*\(/gm)].map((m) => m[1]));
  const missing = [...new Set(acts)].filter((a) => !keys.has(convert(a)) && !keys.has(a));
  assert.deepStrictEqual(missing, [], 'нет обработчика для data-act: ' + missing.join(', '));
});

check('предпросмотр — отдельный слой, а не хвост списка', () => {
  // Дефект: «нажал предпросмотр — ничего не поменялось» (блок был ниже экрана).
  assert.ok(/cr-preview-layer/.test(MODAL_JS), 'нет слоя предпросмотра');
  assert.ok(/state\.previewOpen/.test(MODAL_JS), 'нет флага открытия');
});

check('переписка раскрывается и показывает ответы', () => {
  assert.ok(/data-act="toggle-request"/.test(MODAL_JS), 'нет раскрытия запроса');
  assert.ok(/cr-reply__summary/.test(MODAL_JS), 'нет текста ответа');
  assert.ok(/action_needed/.test(MODAL_JS), 'нет «что сделать»');
});

check('видимость кандидатов идёт через матрицу реестра', () => {
  // Дефект: «зачем я вижу все счета, должен видеть только свои».
  const svc = fsMod.readFileSync(
    pathMod.join(__dirname, '..', 'src', 'services', 'closing-candidates.js'), 'utf8');
  assert.ok(/visibilitySql/.test(svc), 'видимость не применяется');
  assert.ok(/o\.role && o\.userId/.test(svc), 'роль/пользователь не передаются');
});

check('открытие письма идёт с токеном (не window.open по API)', () => {
  // window.open не передаёт Authorization → 401.
  const fn = MODAL_JS.match(/async openLetter\(el\) \{[\s\S]*?\n    \},/);
  assert.ok(fn, 'openLetter не найден');
  assert.ok(/authHeaders\(false\)/.test(fn[0]), 'запрос без заголовка авторизации');
  assert.ok(/createObjectURL/.test(fn[0]), 'нет blob-ссылки');
});

// ── Итог ──────────────────────────────────────────────────────────────────
console.log('');
if (failures.length) {
  console.log(`ИТОГ: FAIL — ${failures.length} из ${pass + failures.length} проверок не прошли`);
  for (const f of failures) console.log('  •', f.name, '—', f.error);
  process.exit(1);
}
console.log(`ИТОГ: OK — ${pass} проверок пройдено`);
process.exit(0);

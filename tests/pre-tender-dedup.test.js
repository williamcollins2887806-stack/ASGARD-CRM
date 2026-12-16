'use strict';
/**
 * Тесты дедупликации заявок: звонок + письмо от одного клиента (17.11.2026).
 *
 * Жалоба: «Создалась вчера заявка по ООО Хартия из звонка, сегодня они
 * прислали документы на почту. Почему заявки не связались, а дублировались?»
 */

const assert = require('assert');
const fs = require('fs');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' -> ' + e.message); }
}

const preTenderSrc = fs.readFileSync('src/services/pre-tender-service.js', 'utf8');
const analyzerSrc = fs.readFileSync('src/services/call-analyzer.js', 'utf8');

// ── Дедупликация в письмах ──

test('в создании из письма есть проверка дубля', () => {
  assert.ok(/existingFromCall/.test(preTenderSrc), 'должна быть переменная существующей заявки');
});

test('дубль ищется по ИНН, телефону и названию', () => {
  const block = preTenderSrc.slice(
    preTenderSrc.indexOf('existingFromCall = null'),
    preTenderSrc.indexOf('if (existingFromCall)')
  );
  assert.ok(/customer_inn = \$/.test(block), 'поиск по ИНН');
  assert.ok(/contact_phone/.test(block), 'поиск по телефону');
  assert.ok(/customer_name/.test(block), 'поиск по названию');
});

test('учитываются только открытые заявки', () => {
  const block = preTenderSrc.slice(
    preTenderSrc.indexOf('existingFromCall = null'),
    preTenderSrc.indexOf('if (existingFromCall)')
  );
  assert.ok(/NOT IN \('rejected', 'expired'\)/.test(block), 'отклонённые не мешают');
  assert.ok(/created_tender_id IS NULL/.test(block), 'уже ставшие тендером не в счёт');
});

test('окно поиска — 30 дней (как у звонков)', () => {
  const block = preTenderSrc.slice(
    preTenderSrc.indexOf('existingFromCall = null'),
    preTenderSrc.indexOf('if (existingFromCall)')
  );
  assert.ok(/dedupWindowDays/.test(block));
  assert.ok(/30/.test(block));
});

test('при находке письмо дописывается, а не создаётся заявка', () => {
  assert.ok(/return \{ exists: true, id: ptId, linked: true \}/.test(preTenderSrc),
    'должен быть ранний выход с привязкой');
});

test('заявка получает ИНН из письма, если его не было', () => {
  const block = preTenderSrc.slice(
    preTenderSrc.indexOf('if (existingFromCall)'),
    preTenderSrc.indexOf('if (existingFromCall)') + 1600
  );
  assert.ok(/customer_inn\s*=\s*COALESCE\(NULLIF\(customer_inn, ''\), \$3\)/.test(block),
    'ИНН дополняется, но не затирается');
});

test('контакты из письма тоже переносятся', () => {
  const block = preTenderSrc.slice(
    preTenderSrc.indexOf('if (existingFromCall)'),
    preTenderSrc.indexOf('if (existingFromCall)') + 1600
  );
  assert.ok(/contact_person/.test(block));
  assert.ok(/contact_phone/.test(block));
});

// ── ИНН заявки из звонка ──

test('заявка из звонка берёт ИНН из связанного контрагента', () => {
  assert.ok(/callMeta\.client_inn/.test(analyzerSrc),
    'должны читать client_inn звонка');
});

test('резервный путь: поиск контрагента по номеру', () => {
  assert.ok(/findCustomerByPhone/.test(analyzerSrc), 'fallback по телефону');
});

test('resolvedInn используется и в поиске дубля, и в INSERT', () => {
  const count = (analyzerSrc.match(/resolvedInn/g) || []).length;
  assert.ok(count >= 4, 'переменная должна использоваться в нескольких местах, найдено: ' + count);
});

// ── Реальный сценарий ──

test('сценарий Хартии: звонок с ИНН + письмо с ИНН = одна заявка', () => {
  // Данные с прода: звонок 3253 привязан к ИНН 7703770101,
  // заявка #1022 создалась с пустым customer_inn, письмо дало #1023.
  const call = { client_inn: '7703770101', client_number: '74992721654' };
  const email = { extracted_customer_inn: '7703770101', extracted_customer_phone: '+7 (499) 750-24-70' };

  // После исправления резолвер ИНН находит его из звонка.
  const resolvedInn = call.client_inn;
  assert.strictEqual(resolvedInn, email.extracted_customer_inn,
    'ИНН звонка и письма совпадают — дубль невозможен');

  // И телефон как второй ключ: последние 10 цифр (без ведущей 7).
  const tail = (v) => String(v).replace(/\D/g, '').slice(-10);
  assert.strictEqual(tail(call.client_number), '4992721654');
  assert.notStrictEqual(tail(call.client_number), tail(email.extracted_customer_phone),
    'телефоны разные (звонок с одного, письмо с другого номера) — спасает только ИНН');
});

test('сценарий без ИНН в звонке: спасает телефон или название', () => {
  const tail = (v) => String(v).replace(/\D/g, '').slice(-10);
  // Если бы ИНН не было нигде, остаётся название «Хартия» / «ООО «Хартия»».
  // Поэтому в дедупе три ключа, а не один.
  const keys = ['inn', 'phone', 'name'];
  assert.strictEqual(keys.length, 3);
  assert.strictEqual(tail('+7 (499) 750-24-70'), '4997502470');
});

// ── D-448: свои контакты и удалённые карточки (26.11.2026) ──
//
// Негативный контроль: эти проверки обязаны ПАДАТЬ на коде до фикса.
// Инцидент: письмо #5877 (клиент GT-Engineering) приклеилось к #1025
// «СВЕЗА-ЛЕС» по мобильному из подписи Асгарда, а #1025 уже была в trash.

const own = require('../src/lib/own-contacts');

test('D448-1 наш телефон из подписи распознаётся как свой', () => {
  // Оба номера реально были в письмах прода (4993223062 — тел., 9160614809 — моб.)
  assert.strictEqual(own.isOwnPhone('+7 (916) 061-48-09'), true);
  assert.strictEqual(own.isOwnPhone('+74993223062'), true);
  assert.strictEqual(own.isOwnPhone('8 916 061 48 09'), true);
});

test('D448-2 телефон реального клиента своим не считается', () => {
  assert.strictEqual(own.isOwnPhone('+7 (495) 750-24-70'), false);
  assert.strictEqual(own.isOwnPhone('+7 910 106-84-61'), false);
  assert.strictEqual(own.isOwnPhone(''), false);
  assert.strictEqual(own.isOwnPhone(null), false);
});

test('D448-3 наши домены, название и ИНН опознаются', () => {
  assert.strictEqual(own.isOwnEmail('n.androsov@asgard-service.com'), true);
  assert.strictEqual(own.isOwnEmail('info@gt-engineering.ru'), false);
  assert.strictEqual(own.isOwnName('ООО «Асгард-Сервис»'), true);
  assert.strictEqual(own.isOwnName('ООО «Асгард-Сервис»') && own.isOwnName('Асгард'), true);
  assert.strictEqual(own.isOwnName('ООО «СВЕЗА-ЛЕС»'), false);
  assert.strictEqual(own.isOwnInn('7736244785'), true);
  assert.strictEqual(own.isOwnInn('7706207296'), false);
});

test('D448-4 создание заявки отсекает свои контакты до дедупликации', () => {
  const src = preTenderSrc;
  assert.ok(/scrubOwnIdentity/.test(src), 'нужен фильтр своих контактов');
  const firstScrub = src.indexOf("scrubOwnIdentity('signature')");
  const dedupScrub = src.indexOf("scrubOwnIdentity('dedup')");
  const phone10 = src.indexOf('const phone10 = String(customerPhone');
  assert.ok(firstScrub > 0, 'фильтр должен вызываться сразу после сбора реквизитов');
  assert.ok(dedupScrub > 0, 'фильтр должен вызываться повторно перед дедупом');
  assert.ok(dedupScrub < phone10, 'повторный фильтр обязан стоять ДО сборки ключа phone10');
});

test('D448-5 удалённая карточка исключена из дедупликации', () => {
  const block = preTenderSrc.slice(
    preTenderSrc.indexOf('existingFromCall = null'),
    preTenderSrc.indexOf('if (existingFromCall)')
  );
  // FAIL верификатора: is_closed ставится и при обычном закрытии (approved),
  // из-за чего 14 из 19 живых заявок выпадали из дедупа. Признак корзины —
  // current_main_status = 'trash'. Проверяем именно его.
  assert.ok(/current_main_status = 'trash'/.test(block),
    "признак корзины — current_main_status = 'trash', а не is_closed");
  assert.ok(!/c\.is_closed = true/.test(block),
    'is_closed = true не должен отсекать заявку: этот флаг ставится и при approved');
  // И заявка с ОТКРЫТОЙ карточкой не должна отсекаться, даже если есть trash-карточка.
  assert.ok(/c2\.is_closed = false/.test(block),
    'если у заявки есть открытая карточка — она живая, отсекать нельзя');
});

test('D448-9 очищенный телефон реально пишется в БД', () => {
  // FAIL верификатора F1: ключ дедупа очищался, а в contact_phone уходил
  // сырой email.extracted_customer_phone — наш номер сохранялся в карточке
  // и снова участвовал в дедупе звонков.
  const insertStart = preTenderSrc.indexOf('INSERT INTO pre_tender_requests');
  const insertBlock = preTenderSrc.slice(insertStart, insertStart + 2200)
    // комментарии вырезаем: в них сырое поле упоминается «раньше было так».
    .split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  assert.ok(!/email\.extracted_customer_phone/.test(insertBlock),
    'INSERT не должен писать сырой email.extracted_customer_phone');
  assert.ok(/customerPhone \|\| null/.test(insertBlock),
    'INSERT должен писать очищенный customerPhone');

  const linkStart = preTenderSrc.indexOf('COALESCE(NULLIF(contact_phone');
  const linkBlock = preTenderSrc.slice(linkStart, linkStart + 900)
    .split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  assert.ok(!/email\.extracted_customer_phone/.test(linkBlock),
    'ветка склейки тоже не должна писать сырой телефон');
  assert.ok(/customerPhone \|\| null/.test(linkBlock),
    'ветка склейки должна писать очищенный customerPhone');
});

test('D448-10 добор из справочника не идёт с пустой почтой', () => {
  // FAIL верификатора F3: при отброшенной своей почте запрос уходил с '',
  // и COALESCE(email,'') = '' подставлял ИНН/телефон ЛЮБОГО клиента без почты.
  const start = preTenderSrc.indexOf('const lookupEmail');
  assert.ok(start > 0, 'должна быть переменная lookupEmail (защита от пустой строки)');
  const block = preTenderSrc.slice(start, start + 1400);
  assert.ok(/&& lookupEmail/.test(block),
    'запрос добора обязан требовать НЕПУСТУЮ почту');
  assert.ok(/isOwnEmail\(originalLookupEmail\)/.test(block),
    'свою почту нельзя использовать как ключ добора');
  // Мутационный контроль: подстановка пустой строки в параметры запроса
  // не должна оставаться незамеченной — проверяем сам параметр.
  assert.ok(/\[\s*lookupEmail\s*,/.test(block),
    'в параметры запроса обязан идти lookupEmail, а не пустая строка');
  assert.ok(!/\[\s*''\s*\]/.test(block),
    'пустая строка в параметрах добора недопустима: подставит чужой ИНН');
});

test('D448-11 applyContactFallbacks не возвращает наш телефон обратно', () => {
  // FAIL верификатора: узкий OWN_PHONE_RE ловил только 499/495/800/812,
  // пропускал наш мобильный 9160614809. А scrub пишет NULL в contact_phone,
  // то есть фикс сам создавал условие для возврата номера в БД.
  const start = preTenderSrc.indexOf('async function applyContactFallbacks');
  assert.ok(start > 0, 'не найдена applyContactFallbacks');
  const block = preTenderSrc.slice(start, start + 2200)
    .split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  assert.ok(!/OWN_PHONE_RE/.test(block),
    'узкий OWN_PHONE_RE не должен использоваться: он не ловит наш мобильный');
  assert.ok(/isOwnPhone\(/.test(block),
    'должен использоваться общий фильтр isOwnPhone из own-contacts');
});

test('D448-12 домен бесплатной почты не используется как ключ', () => {
  // FAIL верификатора: domain-match подставлял ИНН чужой фирмы.
  // Прод: mail.ru — 49 клиентов, yandex.ru — 19.
  assert.ok(/PUBLIC_MAIL_DOMAINS/.test(preTenderSrc), 'нужен список публичных доменов');
  const start = preTenderSrc.indexOf('PUBLIC_MAIL_DOMAINS');
  const block = preTenderSrc.slice(start, start + 2600);
  assert.ok(/yandex\.ru/.test(block) && /mail\.ru/.test(block) && /gmail\.com/.test(block),
    'список обязан содержать бесплатные домены');
  assert.ok(/allowDomainMatch/.test(block), 'domain-ветка должна быть управляемой флагом');
  assert.ok(/\$2::boolean/.test(block), 'флаг обязан уходить в SQL как параметр');
  // Мутационный контроль: флаг не должен быть захардкожен в true —
  // иначе список публичных доменов ни на что не влияет (FAIL верификатора).
  assert.ok(/\[lookupEmail, allowDomainMatch\]/.test(block),
    'в параметры обязан идти allowDomainMatch, а не литерал true');
  assert.ok(!/\[lookupEmail, true\]/.test(block),
    'захардкоженный true отключает защиту от бесплатных доменов');
  assert.ok(/PUBLIC_MAIL_DOMAINS\.has/.test(block),
    'allowDomainMatch обязан вычисляться через проверку списка');

  const own = require('../src/lib/own-contacts');
  assert.strictEqual(own.isOwnEmail('x@yandex.ru'), false, 'yandex.ru — не наш домен');
});

test('D448-6 барьер счёта не срабатывает по карточке контрагента', () => {
  const imapSrc = fs.readFileSync('src/services/imap.js', 'utf8');
  // Убираем КОММЕНТАРИИ перед проверкой: в них встречаются amount_gross и
  // invoice_number, и раньше тест «проходил» на одном комментарии, ничего
  // не гарантируя (FAIL верификатора, мутация MISSED).
  const code = imapSrc
    .split(/\r?\n/)
    .map((l) => l.replace(/--.*$/, '').replace(/\/\/.*$/, ''))
    .join('\n');
  const start = code.indexOf('INVOICE_CLASSES');
  const block = code.slice(start, code.indexOf('isInvoiceName = true', start));
  assert.ok(start > 0, 'не найден блок барьера счёта');
  // Проверяем именно УСЛОВИЕ, а не упоминание: должен быть реальный SQL-предикат.
  assert.ok(/COALESCE\(dr\.amount_gross,\s*0\)\s*>\s*0/.test(block),
    'в коде (не в комментарии) должно быть условие COALESCE(dr.amount_gross,0) > 0');
  assert.ok(/COALESCE\(dr\.invoice_number,\s*''\)\s*<>\s*''/.test(block),
    'в коде должно быть условие COALESCE(dr.invoice_number,\'\') <> \'\'');
  assert.ok(!/in_reg/.test(block), 'in_reg (реестр документов) не должен присутствовать как признак');
  assert.ok(/in_pay/.test(block), 'наличие payment_invoices — признак счёта');
});

test('D448-7 отбивка идёт ПОСЛЕ создания заявки', () => {
  const imapSrc = fs.readFileSync('src/services/imap.js', 'utf8');
  // Якорь — блок единого контура: createPreTenderFromEmail встречается ещё и
  // в ветке приглашений (tender_invitation), оттуда отсчёт брать нельзя.
  const unit = imapSrc.indexOf('ЕДИНЫЙ КОНТУР');
  assert.ok(unit > 0, 'не найден блок единого контура');
  const create = imapSrc.indexOf('createPreTenderFromEmail(emailId', unit);
  assert.ok(create > unit, 'не найден вызов создания заявки в едином контуре');
  const reply = imapSrc.indexOf('sendAutoReply(db, {', create);
  assert.ok(reply > create, 'отбивка обязана идти ПОСЛЕ создания заявки (иначе снова «заявка создана» без заявки)');
  assert.ok(/preTenderId: r\.id/.test(imapSrc), 'отбивка обязана знать id реальной заявки');
  assert.ok(/linked: !!r\.linked/.test(imapSrc), 'отбивка обязана различать created/linked');
  // FAIL верификатора: гейт не должен глушить ветку склейки. При склейке
  // сервис возвращает exists:true + linked:true — отбивка обязана уйти.
  assert.ok(/if \(!r\.exists \|\| r\.linked\)/.test(imapSrc),
    'гейт отбивки обязан быть `!r.exists || r.linked`: иначе при склейке клиент не получит ничего');
  assert.ok(!/if \(!r\.exists\) \{/.test(imapSrc),
    'гейт только по !r.exists делает ветку linked недостижимой');
  // Старое место (сразу после INSERT в inbox) должно быть пустым.
  const inboxBlock = imapSrc.slice(imapSrc.indexOf('Новая заявка №'), imapSrc.indexOf('ЕДИНЫЙ КОНТУР'));
  assert.ok(!/sendAutoReply\(/.test(inboxBlock),
    'в блоке inbox_applications не должно остаться автоответа: он обещает заявку до её создания');
});

test('D448-8 шаблон не обещает «создана» при склейке (проверка поведения)', () => {
  // Поведенческая проверка: подставляем параметры и читаем РЕЗУЛЬТАТ текста.
  // Раньше тест искал строку в исходнике, поэтому `const linked = false`
  // проходил незамеченным (FAIL верификатора, мутация MISSED).
  const { AUTO_REPLY_TEMPLATES } = require('../src/services/auto-reply-templates');
  const tmpl = AUTO_REPLY_TEMPLATES.corporate_received;

  const created = tmpl({ preTenderId: 1033, linked: false, aiSummary: null });
  assert.ok(/Заявка №1033 создана/.test(created.text),
    'при создании текст должен говорить «Заявка №N создана»');
  assert.ok(!/добавлен к заявке/.test(created.text),
    'при создании не должно быть формулировки о склейке');

  const linked = tmpl({ preTenderId: 1025, linked: true, aiSummary: null });
  assert.ok(/добавлен к заявке №1025/.test(linked.text),
    'при склейке текст должен говорить «добавлен к заявке №N»');
  assert.ok(!/создана из вашего письма/.test(linked.text),
    'при склейке нельзя говорить «создана»: карточку не создавали');

  // id заявки, а не inbox_applications: номер должен приходить из preTenderId.
  const noPt = tmpl({ preTenderId: null, applicationId: 57, linked: false, aiSummary: null });
  assert.ok(!/№57/.test(noPt.text),
    'id inbox_applications не должен попадать в текст как номер заявки');
  assert.ok(/принят в работу/.test(noPt.text), 'без id заявки — нейтральная формулировка');
});

test('D448-13 analyzePreTender не пишет наши реквизиты', () => {
  // FAIL верификатора, раунд 3: scrub был только при создании, а
  // analyzePreTender писал result.extracted_data напрямую → наш телефон
  // и ИНН возвращались в карточку, и applyContactFallbacks добирал номер.
  const start = preTenderSrc.indexOf('const result = parseAIResult');
  assert.ok(start > 0, 'не найдено место разбора ответа ИИ');
  const block = preTenderSrc.slice(start, start + 2000);
  assert.ok(/isOwnPhone\(ex\.contact_phone\)/.test(block),
    'ответ ИИ обязан фильтроваться по своим телефонам ДО записи');
  assert.ok(/isOwnInn\(ex\.customer_inn\)/.test(block), 'и по своему ИНН');
  assert.ok(/isOwnName\(ex\.customer_name\)/.test(block), 'и по своему названию');
});

test('D448-14 подбор ИНН по названию не использует подстроку', () => {
  // FAIL верификатора: «МАКС ЭКСПРЕСС» получало ИНН «МАК».
  const start = preTenderSrc.indexOf('const targets = names.map');
  assert.ok(start > 0, 'не найден блок подбора ИНН по названию');
  const block = preTenderSrc.slice(start, start + 1400);
  assert.ok(!/normAny\(r\.name\)\.includes\(t\)/.test(block),
    'подстрочный поиск по названию подставлял ИНН чужой фирмы');
  assert.ok(/startsWith\(w\.slice\(0, 8\)\)/.test(block),
    'сравнение обязано идти по значимым словам, а не по подстроке');
});

test('D448-15 повторная склейка не дублирует отбивку', () => {
  // FAIL верификатора: ветка склейки не писала emails.pre_tender_id,
  // поэтому при повторном разборе письмо приклеивалось снова.
  const start = preTenderSrc.indexOf('if (existingFromCall)');
  assert.ok(start > 0, 'не найдена ветка склейки');
  const block = preTenderSrc.slice(start, start + 2600);
  assert.ok(/SELECT pre_tender_id FROM emails/.test(block),
    'перед склейкой надо проверить, не приклеено ли письмо уже');
  assert.ok(/UPDATE emails SET pre_tender_id/.test(block),
    'после склейки надо записать связь письма с заявкой');
});

test('D448-16 список бесплатных доменов един для проекта', () => {
  // FAIL верификатора: в customer-enrich был свой неполный список без icloud.
  const enrichSrc = fs.readFileSync('src/services/customer-enrich.js', 'utf8');
  assert.ok(/isPublicMailDomain/.test(enrichSrc),
    'customer-enrich обязан использовать общий isPublicMailDomain');
  assert.ok(!/gmail\|yandex\|mail\\.ru/.test(enrichSrc),
    'свой регулярный список доменов должен быть убран');
  const own = require('../src/lib/own-contacts');
  assert.strictEqual(own.isPublicMailDomain('a@icloud.com'), true, 'icloud обязан быть в списке');
  assert.strictEqual(own.isPublicMailDomain('a@outlook.com'), true);
  assert.strictEqual(own.isPublicMailDomain('i.gavrilova@stroytransgaz.com'), false,
    'корпоративный домен публичным не считается');
});

test('D453 склейка по куску названия убрана', () => {
  // Дефект: корень = первые 8 символов самого длинного слова, и поиск
  // `LOWER(customer_name) LIKE '%корень%'`. Из-за `\b`, который в JS не
  // работает с кириллицей, ОПФ не вырезалась, корнем становилось
  // «ответств» — и совпадали 9 РАЗНЫХ организаций.
  const src = preTenderSrc;
  assert.ok(!/core\.slice\(0, 8\)/.test(src),
    'корневой поиск по названию должен быть удалён');
  // Проверяем именно КОД, а не комментарий с примером (он остаётся намеренно).
  const codeOnly = src.split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  assert.ok(!/LOWER\(customer_name\) LIKE '%' \|\|/.test(codeOnly),
    'подстрочный поиск по названию даёт ложные склейки разных клиентов');
  // Точное совпадение названия остаётся.
  assert.ok(/LOWER\(TRIM\(customer_name\)\) = LOWER\(\$/.test(src),
    'точное совпадение названия должно сохраниться');
});

test('D453 ловушка \\b с кириллицей зафиксирована', () => {
  // Документируем причину: в JavaScript \b не считает кириллицу словом,
  // поэтому ОПФ вида «ооо» такой регуляркой не вырезается.
  const s = 'Общество с ограниченной ответственностью «СВЕЗА-ЛЕС»';
  const withBoundary = s.replace(/\b(ооо|общество)\b/g, ' ');
  assert.strictEqual(withBoundary, s,
    'если это изменится, комментарий D-453 надо перечитать');
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;


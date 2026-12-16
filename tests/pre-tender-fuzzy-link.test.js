#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * tests/pre-tender-fuzzy-link.test.js — D-451.
 *
 * Письмо без реквизитов не находило заявку из звонка: клиент назвал
 * организацию голосом, а в письме только имя и модель оборудования.
 * Инцидент 26.11.2026: звонок #3407 (Юрий, ГБУ «Моспортобъект», котёл
 * Висман Витамакс 4,2) и письмо #5876 про тот же котёл — две карточки.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const fz = require('../src/services/pre-tender-fuzzy-link');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' -> ' + e.message); }
}

// ── Модель оборудования ──

test('модель распознаётся в латинской записи', () => {
  const m = fz.extractEquipmentModels('Газовый котёл Viessmann Vitomax 4,2 МВт');
  assert.ok(m.some((x) => /vitomax/.test(x)), 'ожидалась vitomax, получено: ' + m.join('|'));
});

test('модель распознаётся в русской записи через слова', () => {
  // Клиент надиктовал «Висман Витамакс 4,2 мегаватта» — цифра отделена словами.
  const m = fz.extractEquipmentModels('котел газовый Висман Витамакс 4,2 мегаватта');
  assert.ok(m.some((x) => /витамакс/.test(x)), 'ожидалась витамакс, получено: ' + m.join('|'));
});

test('служебные фразы не считаются моделью', () => {
  const m = fz.extractEquipmentModels('Письмо 26.11.2026, тема 5, сумма 1000 руб, тендер 4.2.80');
  assert.deepStrictEqual(m, [], 'служебные числа попали в модели: ' + m.join('|'));
});

// ── Сопоставление ──

test('кириллица и латиница одной марки совпадают', () => {
  // Ровно инцидент: карточка из звонка писалась латиницей, письмо пришло кириллицей.
  assert.strictEqual(fz.modelsMatch('висман витамакс 4,2', 'vitomax 4,2'), true);
  assert.strictEqual(fz.modelsMatch('висман витамакс 4,2', 'viessmann vitomax 4,2'), true);
});

test('разные модели одной марки не совпадают', () => {
  assert.strictEqual(fz.modelsMatch('витамакс 4,2', 'витамакс 5,0'), false,
    'разная мощность — разное оборудование');
  assert.strictEqual(fz.modelsMatch('ку-112', 'ку-101'), false);
});

test('разное оборудование с одинаковым числом не совпадает', () => {
  assert.strictEqual(fz.modelsMatch('котел 4,2', 'градирня 4,2'), false,
    'общее слово «4,2» не делает оборудование одним');
});

// ── Имя контакта ──

test('имя приводится к основе', () => {
  assert.strictEqual(fz.firstName('Юрий Георгиевич'), 'юрий');
  assert.strictEqual(fz.firstName('Юрий'), 'юрий');
  // Сравнение по первым символам: «Юрий» и «Юрий Георгиевич» — одно лицо.
  assert.strictEqual(fz.firstName('Юрий Георгиевич').slice(0, 4), fz.firstName('Юрий').slice(0, 4));
});

test('имя из письма не путается с названием организации', () => {
  // «Общество с ограниченной ответственностью» не должно дать имя «общество».
  const n = fz.firstName('Общество с ограниченной ответственностью «СВЕЗА-ЛЕС»');
  assert.notStrictEqual(n, 'общество', 'ОПФ принята за имя контакта');
});

// ── Склейка: сценарий инцидента ──

test('письмо #5876 склеивается с заявкой из звонка #1033', async () => {
  // Эмулируем БД: одна заявка из звонка с моделью и именем.
  const rows = [{
    id: 1033,
    contact_person: 'Юрий',
    customer_name: 'ГБУ «Моспортобъект»',
    work_title: 'Промышленный сервис — Газовый котёл Viessmann Vitomax 4,2 МВт',
    work_description: 'Механическая очистка дымогарных труб от нагара',
    ai_work_type: 'Очистка котлов',
    contact_phone: '79160061438',
    customer_inn: '7702059311'
  }];
  const db = { query: async () => ({ rows }) };
  const emailText = 'Тема: Механическая очистка котла от сажи. '
    + 'У нас котел газовый Висман Витамакс 4,2 мегаватта. Юрий Георгиевич (3660746@mail.ru)';
  const hit = await fz.findSpokenPreTenderForEmail(db, {
    contactName: 'Юрий Георгиевич',
    text: emailText
  });
  assert.ok(hit, 'склейка не найдена — будет создан дубль');
  assert.strictEqual(hit.id, 1033);
  assert.ok(/витамакс|vitomax/i.test(hit.reason), 'в причине должна быть модель: ' + hit.reason);
});

test('неоднозначность (две заявки с той же моделью) не склеивается', async () => {
  // Ложная склейка хуже дубля: две разные работы с одинаковым котлом.
  const rows = [
    { id: 2001, contact_person: 'Юрий', customer_name: 'А', work_title: 'Котёл Vitomax 4,2', work_description: '', ai_work_type: '', contact_phone: '1', customer_inn: '1' },
    { id: 2002, contact_person: 'Юрий', customer_name: 'Б', work_title: 'Котёл Vitomax 4,2', work_description: '', ai_work_type: '', contact_phone: '2', customer_inn: '2' }
  ];
  const db = { query: async () => ({ rows }) };
  const hit = await fz.findSpokenPreTenderForEmail(db, {
    contactName: 'Юрий', text: 'очистка котла Vitomax 4,2'
  });
  assert.strictEqual(hit, null, 'при двух кандидатах склейка запрещена');
});

test('другое имя при той же модели не склеивается', async () => {
  const rows = [{
    id: 3001, contact_person: 'Пётр', customer_name: 'В',
    work_title: 'Котёл Vitomax 4,2', work_description: '', ai_work_type: '',
    contact_phone: '1', customer_inn: '1'
  }];
  const db = { query: async () => ({ rows }) };
  const hit = await fz.findSpokenPreTenderForEmail(db, {
    contactName: 'Юрий', text: 'очистка котла Vitomax 4,2'
  });
  assert.strictEqual(hit, null, 'разные люди с одинаковым котлом — разные заявки');
});

test('другая модель не склеивается', async () => {
  const rows = [{
    id: 4001, contact_person: 'Юрий', customer_name: 'Г',
    work_title: 'Котёл КУ-112', work_description: '', ai_work_type: '',
    contact_phone: '1', customer_inn: '1'
  }];
  const db = { query: async () => ({ rows }) };
  const hit = await fz.findSpokenPreTenderForEmail(db, {
    contactName: 'Юрий', text: 'очистка котла Vitomax 4,2'
  });
  assert.strictEqual(hit, null, 'КУ-112 и Vitomax 4,2 — разное оборудование');
});

// ── Подключение в сервис ──

test('D452 заказчик = отправитель, а не плательщик из вложения', () => {
  // Инцидент 27.11.2026, письмо #5876: клиент ГБУ «Моспортобъект» просил
  // очистить котёл, а во вложении была карточка плательщика ООО «АРСЕНАЛ».
  // ИИ положил плательщика в extracted_customer_name → заявка #1034 ушла
  // в маркетплейс с чужим заказчиком.
  const src = fs.readFileSync(path.join(ROOT, 'src/services/pre-tender-service.js'), 'utf8');
  assert.ok(/extractedLooksLikePayer/.test(src),
    'нужен признак «extracted_* описывает плательщика, а не клиента»');
  assert.ok(/senderCompany && email\.extracted_customer_name/.test(src),
    'сравнение идёт между компанией отправителя и extracted_customer_name');
  const start = src.indexOf('extractedLooksLikePayer');
  const block = src.slice(start, start + 1200);
  assert.ok(/customerName = extractedLooksLikePayer\s*\?\s*senderCompany/.test(block),
    'при плательщике заказчиком становится компания отправителя');
  assert.ok(/customerInn = extractedLooksLikePayer \? null/.test(block),
    'ИНН плательщика нельзя тащить в заявку клиента');
});

test('createPreTenderFromEmail вызывает fuzzy-склейку после обычного дедупа', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/services/pre-tender-service.js'), 'utf8');
  assert.ok(/findSpokenPreTenderForEmail/.test(src), 'сервис должен вызывать fuzzy-склейку');
  const guard = src.indexOf('if (!existingFromCall) {');
  assert.ok(guard > 0, 'fuzzy-склейка должна запускаться, когда обычный дедуп ничего не нашёл');
  // D-452: условие «нет реквизитов» снято — реквизиты могут принадлежать
  // плательщику из вложения, и тогда устное обращение не находится.
  assert.ok(!/!existingFromCall && !customerInn && !customerPhone/.test(src),
    'нельзя отключать fuzzy по наличию реквизитов: они могут быть чужими');
  const mainDedup = src.indexOf('existingFromCall = null');
  assert.ok(guard > mainDedup, 'fuzzy-склейка идёт после обычного дедупа');
});

test('имя контакта извлекается из подписи письма', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/services/pre-tender-service.js'), 'utf8');
  assert.ok(/contactName: null/.test(src), 'extractSignatureData должен возвращать contactName');
  assert.ok(/out\.contactName = /.test(src), 'имя контакта должно заполняться');
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;

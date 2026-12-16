'use strict';

/**
 * Unit: распознавание исходящего акта / XML УПД.
 * Запуск: node tests/unit/act-doc-extract.test.js
 */

const assert = require('assert');
const {
  extractOutgoingAct,
  extractFromXml,
  extractActNumber,
  toDraftFields
} = require('../../src/services/act-doc-extract');

function ok(cond, msg) {
  assert.ok(cond, msg);
}

const SAMPLE_TEXT = `
Акт об оказании услуг № 260825/01 от 25.08.2026 г.

Исполнитель: ООО «Асгард-Сервис», ИНН 1234567890
Покупатель: ООО «Газпром Нефть Шельф», ИНН 7725610285
КПП 784101001

Наименование работ: очистка емкостного парка
Всего к оплате: 15 847 546,48 руб.
В том числе НДС 22%: 2 857 474,48 руб.
Сумма без НДС: 12 990 072,00 руб.
`;

const SAMPLE_XML = `<?xml version="1.0" encoding="windows-1251"?>
<Файл>
  <Документ НомерДок="УПД-771" ДатаДок="10.09.2026">
    <СвСчФакт НомерСчФ="УПД-771" ДатаСчФ="10.09.2026">
      <СвПрод>
        <ИдСв ИННЮЛ="1234567890" НаимОрг="ООО Асгард-Сервис"/>
      </СвПрод>
      <СвПокуп>
        <ИдСв ИННЮЛ="7705506818" НаимОрг="ООО ЮНИКС"/>
      </СвПокуп>
    </СвСчФакт>
    <ТаблСчФакт СтТовБезНДСВсего="100000.00" СтТовУчНалВсего="122000.00">
      <СумНал>22000.00</СумНал>
    </ТаблСчФакт>
  </Документ>
</Файл>
`;

function main() {
  ok(extractActNumber(SAMPLE_TEXT) === '260825/01', 'act number from text');

  const got = extractOutgoingAct(SAMPLE_TEXT, { ownInns: ['1234567890'], fileName: 'act.pdf' });
  ok(got.act_number === '260825/01', 'extracted act_number');
  ok(got.act_date === '2026-08-25', 'extracted act_date got=' + got.act_date);
  ok(got.customer_inn === '7725610285', 'buyer inn, not ours');
  ok(/Шельф/i.test(got.customer_name || ''), 'buyer name: ' + got.customer_name);
  ok(got.amount_gross != null && got.amount_gross > 1000, 'gross amount');
  ok(got.doc_kind === 'act', 'doc_kind act');

  const xml = extractFromXml(SAMPLE_XML);
  ok(xml, 'xml parsed');
  ok(xml.act_number === 'УПД-771', 'xml number');
  ok(xml.act_date === '2026-09-10', 'xml date');
  ok(xml.customer_inn === '7705506818', 'xml buyer inn');
  ok(xml.amount_gross === 122000, 'xml gross');

  const fromXmlFull = extractOutgoingAct(SAMPLE_XML, { fileName: 'upd.xml' });
  ok(fromXmlFull.source === 'xml', 'xml preferred over text');

  const fields = toDraftFields(got);
  ok(fields.amount > 0, 'draft amount');
  ok(fields.total_amount > fields.amount, 'draft total > amount');
  ok(fields.act_number === '260825/01', 'draft number');

  console.log('act-doc-extract.test.js: OK');
}

main();

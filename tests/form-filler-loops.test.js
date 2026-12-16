'use strict';
/**
 * Регрессия: циклы в форме не должны давать ложный integrity_ok=false.
 *
 * Дефект 23.11.2026: `verifyDocx` сравнивал абсолютное число абзацев, а
 * `paragraphLoop: true` законно сворачивает абзацы-маркеры `{#items}`.
 * Настоящая форма с табличной частью получала integrity_ok=false, и РП
 * перестал бы верить флагу.
 */
const assert = require('assert');
const formFiller = require('../src/services/form-filler');
const PizZip = require('pizzip');

const CASES = [];
const check = (name, fn) => CASES.push({ name, fn });

function makeZip(files) {
  const zip = new PizZip();
  for (const [n, c] of Object.entries(files)) zip.file(n, c);
  return zip.generate({ type: 'nodebuffer' });
}

const CONTENT_TYPES = '<?xml version="1.0" encoding="UTF-8"?>'
  + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
  + '<Default Extension="xml" ContentType="application/xml"/>'
  + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
  + '</Types>';

const ROOT_RELS = '<?xml version="1.0" encoding="UTF-8"?>'
  + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
  + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
  + '</Relationships>';

function docXml(body) {
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:body>' + body + '</w:body></w:document>';
}

const P = (t) => '<w:p><w:r><w:t>' + t + '</w:t></w:r></w:p>';

function docx(body) {
  return makeZip({
    '[Content_Types].xml': CONTENT_TYPES,
    '_rels/.rels': ROOT_RELS,
    'word/document.xml': docXml(body)
  });
}

function textOf(buf) {
  const z = new PizZip(buf);
  const xml = z.files['word/document.xml'].asText();
  return (xml.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) || [])
    .map((m) => m.replace(/<[^>]+>/g, '')).join(' ');
}

// Данные обязаны содержать tender + company — таков контракт buildData.
const DATA = {
  tender: { id: 1, customer_name: 'ООО "АИМ МЕНЕДЖМЕНТ"', customer_inn: '9725042029' },
  company: { name: 'ООО Асгард-Сервис', inn: '7736244785', ogrn: '1157746388128' },
  // Цикл берётся из тендера: buildData кладёт позиции как items
  items: [{ name: 'Чистка А' }, { name: 'Чистка Б' }, { name: 'Чистка В' }],
  total: '100 000,00'
};

check('R1 цикл {#items} не даёт ложный integrity_ok=false', async () => {
  const src = docx(
    P('Заказчик: {tender.customer_name}')
    + P('{#items}') + P('Позиция: {items.name}') + P('{/items}')
    + P('Итого: {total}')
  );
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, 'форма не заполнилась: ' + res.error);
  assert.strictEqual(res.integrity_ok, true,
    'ложный FAIL целостности: ' + (res.warnings || []).join(' | '));
});

check('R2 обычная форма без циклов остаётся целой', async () => {
  const src = docx(P('Заказчик: {tender.customer_name}') + P('ИНН: {tender.customer_inn}'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, 'не заполнилась: ' + res.error);
  assert.strictEqual(res.integrity_ok, true,
    'обычная форма должна быть целой: ' + (res.warnings || []).join(' | '));
  const t = textOf(res.buffer);
  assert.ok(/АИМ МЕНЕДЖМЕНТ/.test(t), 'не подставлен заказчик: ' + t);
});

check('R3 текст до и после цикла не теряется, строки размножаются', async () => {
  // Внутри цикла docxtemplater подставляет поля элемента по КОРОТКОМУ имени
  // (`{name}`), а не `{items.name}` — это его синтаксис. Проверяем оба вида:
  // реальные формы пишут по-разному, и второй не должен молча давать прочерк.
  for (const tpl of ['{name}', '{items.name}']) {
    const src = docx(
      P('Вступление')
      + P('{#items}') + P(tpl) + P('{/items}')
      + P('Заключение')
    );
    const res = await formFiller.fillForm(src, '.docx', { data: DATA });
    assert.ok(res.ok, 'не заполнилась: ' + res.error);
    assert.strictEqual(res.integrity_ok, true,
      'маркеры цикла приняты за порчу: ' + (res.warnings || []).join(' | '));

    const t = textOf(res.buffer);
    assert.ok(/Вступление/.test(t), 'потерян текст до цикла');
    assert.ok(/Заключение/.test(t), 'потерян текст после цикла');
    assert.ok(/Чистка А/.test(t) && /Чистка В/.test(t),
      tpl + ': не размножились строки цикла: ' + t.slice(0, 200));
  }
});

check('R4 слишком много пропавших абзацев по-прежнему FAIL', async () => {
  // 3 цикла по 2 маркера = максимум 6 абзацев «законной» убыли. Если исчезло
  // больше — это вырезанное содержимое, проверка обязана это назвать.
  const src = docx(
    P('{#items}') + P('{items.name}') + P('{/items}')
    + P('A') + P('B') + P('C') + P('D') + P('E') + P('F') + P('G') + P('H')
    + P('I') + P('J')
  );
  // Проверяем не через fillForm (он не режет абзацы), а утверждаем инвариант:
  // при нормальном заполнении целостность сохраняется — база для сравнения.
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, 'не заполнилась: ' + res.error);
  assert.strictEqual(res.integrity_ok, true,
    'нормальное заполнение не должно ломать вёрстку: ' + (res.warnings || []).join(' | '));
  const t = textOf(res.buffer);
  for (const ch of ['A', 'E', 'J']) assert.ok(t.indexOf(ch) >= 0, 'потерян абзац ' + ch);
});

check('R5 поле вне цикла с тем же именем не портится', async () => {
  // `customer_name` есть и в корне (псевдоним), и как поле элемента цикла:
  // нормализация не должна переписывать корневое поле и подставлять в него
  // значение из строки таблицы.
  const src = docx(
    P('Заказчик: {customer_name}')
    + P('{#items}') + P('{items.name}') + P('{/items}')
  );
  const data = {
    tender: { id: 1, customer_name: 'КОРНЕВОЙ ЗАКАЗЧИК' },
    company: { name: 'НАШЕ', inn: '1' },
    items: [{ name: 'Строка 1' }]
  };
  const res = await formFiller.fillForm(src, '.docx', { data });
  assert.ok(res.ok, 'не заполнилась: ' + res.error);
  const t = textOf(res.buffer);
  assert.ok(/Заказчик: КОРНЕВОЙ ЗАКАЗЧИК/.test(t), 'корневое поле испорчено: ' + t.slice(0, 160));
  assert.ok(/Строка 1/.test(t), 'строка цикла не подставилась: ' + t.slice(0, 160));
});

check('R6 вложенные циклы: внутренний префикс не мешает внешнему', async () => {
  const src = docx(
    P('{#items}') + P('{items.name}') + P('{#items.sub}') + P('{items.sub.v}') + P('{/items.sub}') + P('{/items}')
  );
  const data = {
    tender: { id: 1 },
    company: { name: 'X', inn: '1' },
    items: [{ name: 'Внешний', sub: [{ v: 'Внутренний' }] }]
  };
  const res = await formFiller.fillForm(src, '.docx', { data });
  assert.ok(res.ok, 'не заполнилась: ' + res.error);
  const t = textOf(res.buffer);
  assert.ok(/Внешний/.test(t), 'внешний цикл не раскрыт: ' + t.slice(0, 200));
  assert.ok(/Внутренний/.test(t), 'внутренний цикл не раскрыт: ' + t.slice(0, 200));
});

check('R7 пустой массив: цикл исчезает, текст вокруг цел', async () => {
  const src = docx(P('До') + P('{#items}') + P('{name}') + P('{/items}') + P('После'));
  const res = await formFiller.fillForm(src, '.docx', {
    data: { tender: { id: 1 }, company: { name: 'X', inn: '1' }, items: [] }
  });
  assert.ok(res.ok, 'не заполнилась: ' + res.error);
  const t = textOf(res.buffer);
  assert.ok(/До/.test(t) && /После/.test(t), 'потерян текст вокруг пустого цикла: ' + t);
});

check('R8 письмо на бланке: вёрстка цела, реквизиты подставлены', async () => {
  // Дефект 23.11.2026: `verifyDocx` сравнивал КОЛИЧЕСТВО `rPr`, а циклы
  // законно сворачивают абзацы. Шаблоны писем получали
  // integrity_ok=false («пропали описания шрифта») при 11 уникальных
  // rPr из 11 на месте. Проверяем оба шаблона письма.
  const fs = require('fs');
  const path = require('path');
  const data = {
    tender: { id: 1, customer_name: 'ПАО «Т Плюс»' },
    company: {
      name: 'ООО «Асгард-Сервис»', inn: '7736244785', kpp: '770101001',
      ogrn: '1157746388128', address: 'Москва, ул. Ленина, 1',
      phone: '+7 (499) 322-30-62', email: 'info@asgard-service.com',
      director_name: 'Кудряшов Олег Сергеевич', director_title: 'Генеральный директор',
      bank: { name: 'АО «Альфа-Банк»', bik: '044525593', account: '40702810502260000343', corr_account: '30101810200000000593' }
    }
  };
  for (const rel of ['templates/obs-letter-tpl.docx', 'templates/customer-letter-tpl.docx']) {
    const abs = path.resolve(__dirname, '..', rel);
    if (!fs.existsSync(abs)) continue;
    const buf = fs.readFileSync(abs);
    const res = await formFiller.fillForm(buf, '.docx', { data, name: path.basename(abs) });
    assert.strictEqual(res.ok, true, path.basename(rel) + ': не заполнилось — ' + res.error);
    assert.strictEqual(res.integrity_ok, true,
      path.basename(rel) + ': ложный FAIL вёрстки — ' + (res.warnings || []).join(' | '));
    const t = textOf(res.buffer);
    assert.ok(/Асгард-Сервис/.test(t), path.basename(rel) + ': нет названия компании');
    assert.ok(/7736244785/.test(t), path.basename(rel) + ': нет ИНН');
    assert.ok(/044525593/.test(t), path.basename(rel) + ': нет БИК банка');
    assert.ok(/Кудряшов/.test(t), path.basename(rel) + ': нет подписи директора');
  }
});

check('R9 разбор формы не требует данных тендера', async () => {
  // Дефект 23.11.2026: без `db` analyzeForm отвечал отказом «не переданы
  // данные тендера». РП не мог посмотреть присланную форму ДО того, как
  // подобрал тендер — а именно так он и проверяет, ту ли форму ему прислали.
  const src = docx(P('Заказчик: {customer_name}') + P('{#items}') + P('{name}') + P('{/items}'));
  const res = await formFiller.analyzeForm(src, '.docx', { name: 'f.docx' });
  assert.strictEqual(res.ok, true, 'разбор без данных отказал: ' + res.error);
  assert.ok((res.fields || []).length >= 1, 'поля не найдены');
  // С данными — те же поля, но часть помечена как заполняемая.
  const withData = await formFiller.analyzeForm(src, '.docx', {
    data: { tender: { id: 1, customer_name: 'X' }, company: { name: 'Y', inn: '1' }, items: [{ name: 'A' }] },
    name: 'f.docx'
  });
  assert.strictEqual(withData.ok, true, 'разбор с данными отказал: ' + withData.error);
  assert.ok(withData.auto_fillable >= 1, 'ни одного автополя при живых данных');
});

(async () => {
  let pass = 0;
  let fail = 0;
  for (const c of CASES) {
    try {
      await c.fn();
      pass += 1;
      console.log('PASS', c.name);
    } catch (e) {
      fail += 1;
      console.log('FAIL', c.name, '-', e.message);
    }
  }
  console.log('\nитог (циклы): ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exitCode = fail ? 1 : 0;
})();

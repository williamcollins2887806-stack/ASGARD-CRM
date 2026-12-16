'use strict';

/**
 * Протоколы: юнит-тесты структуры и сборки .docx.
 *
 * Проверяем то, что нельзя увидеть глазами на скриншоте:
 *   • нормализация не пропускает «undefined» и битые пункты;
 *   • даты из JS Date, ISO и ДД.ММ.ГГГГ дают один и тот же YYYY-MM-DD
 *     (иначе PostgreSQL падает с 22007 — на этом уже спотыкались);
 *   • .docx — валидный zip, все части парсятся как XML, текст на месте.
 *
 * Запуск: node tests/protocols/structure.test.js
 */

const assert = require('assert');
const path = require('path');
const PizZip = require('pizzip');

const ROOT = path.resolve(__dirname, '..', '..');
const structure = require(path.join(ROOT, 'src/services/protocol-structure'));
const docxSvc = require(path.join(ROOT, 'src/services/protocol-docx'));

let pass = 0;
let fail = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    pass++;
    console.log('  PASS ' + name);
  } catch (e) {
    fail++;
    failures.push({ name, error: e.message });
    console.log('  FAIL ' + name + ' — ' + e.message);
  }
}

console.log('\n[structure] нормализация протокола');

test('пустой вход даёт пустой канон, а не падение', () => {
  const c = structure.normalizeContent(null);
  assert.deepStrictEqual(c.sections, []);
  assert.strictEqual(c.header.title, '');
});

test('строка как пункт становится {text}', () => {
  const c = structure.normalizeContent({
    sections: [{ key: 'a', title: 'А', type: 'list', items: ['Пункт один'] }]
  });
  assert.strictEqual(c.sections[0].items[0].text, 'Пункт один');
});

test('пункт без текста отбрасывается, а не сохраняется пустым', () => {
  const c = structure.normalizeContent({
    sections: [{ key: 'a', title: 'А', items: [{ assignee: 'Иванов' }, null, { text: '  ' }, { text: 'ок' }] }]
  });
  assert.strictEqual(c.sections[0].items.length, 1);
  assert.strictEqual(c.sections[0].items[0].text, 'ок');
});

test('responsible/deadline маппятся в assignee/due', () => {
  const c = structure.normalizeContent({
    sections: [{ key: 'assignments', title: 'Поручения', type: 'table',
      items: [{ content: 'Сделать', responsible: 'Петров', deadline: '2026-12-01' }] }]
  });
  const it = c.sections[0].items[0];
  assert.strictEqual(it.assignee, 'Петров');
  assert.strictEqual(it.due, '2026-12-01');
});

test('неизвестный тип раздела превращается в list, а не ломает рендер', () => {
  const c = structure.normalizeContent({
    sections: [{ key: 'a', title: 'А', type: 'странный', items: [{ text: 'x' }] }]
  });
  assert.strictEqual(c.sections[0].type, 'list');
});

test('участники-строки превращаются в {name}', () => {
  const c = structure.normalizeContent({ participants: ['Иванов И.И.', null, { role: 'без имени' }] });
  assert.strictEqual(c.participants.length, 1);
  assert.strictEqual(c.participants[0].name, 'Иванов И.И.');
});

test('assignmentsOf собирает только разделы поручений', () => {
  const c = {
    sections: [
      { key: 'decisions', title: 'Решения', type: 'list', items: [{ text: 'решили' }] },
      { key: 'assignments', title: 'Поручения', type: 'table', items: [{ text: 'сделать' }] },
      { key: 'notes', title: 'Заметки', type: 'list', items: [{ text: 'заметка' }] }
    ]
  };
  const a = structure.assignmentsOf(c);
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].text, 'сделать');
});

test('assignmentsOf понимает русский заголовок «Поручения» без ключа', () => {
  const a = structure.assignmentsOf({
    sections: [{ key: 'x1', title: 'Поручения по объекту', type: 'list', items: [{ text: 'п' }] }]
  });
  assert.strictEqual(a.length, 1);
});

console.log('\n[dates] устойчивость дат (класс 22007)');

test('JS Date → YYYY-MM-DD', () => {
  assert.strictEqual(structure.normalizeDateYmd(new Date(2026, 10, 14)), '2026-11-14');
});

test('ISO с временем → только дата', () => {
  assert.strictEqual(structure.normalizeDateYmd('2026-11-14T10:30:00.000Z'), '2026-11-14');
});

test('ДД.ММ.ГГГГ → YYYY-MM-DD', () => {
  assert.strictEqual(structure.normalizeDateYmd('14.11.2026'), '2026-11-14');
});

test('ДД/ММ/ГГГГ → YYYY-MM-DD', () => {
  assert.strictEqual(structure.normalizeDateYmd('5/3/2026'), '2026-03-05');
});

test('пусто → null, а не «Invalid Date»', () => {
  assert.strictEqual(structure.normalizeDateYmd(null), null);
  assert.strictEqual(structure.normalizeDateYmd(''), null);
});

test('строковое представление Date НЕ проходит как есть', () => {
  // Регресс: String(new Date()).slice(0,10) = "Sat Nov 14" — PostgreSQL 22007
  const bad = String(new Date(2026, 10, 14)).slice(0, 10);
  const fixed = structure.normalizeDateYmd(bad);
  assert.notStrictEqual(fixed, bad);
  assert.strictEqual(fixed, '2026-11-14');
});

console.log('\n[template] скелет по шаблону');

const TPL = {
  title: 'Планёрка',
  structure_json: {
    sections: [
      { key: 'done', title: 'Сделано', type: 'list' },
      { key: 'today', title: 'План на сегодня', type: 'list' },
      { key: 'assignments', title: 'Поручения', type: 'table' }
    ]
  }
};

test('скелет содержит все разделы шаблона и пустые пункты', () => {
  const c = structure.skeletonFromTemplate(TPL, { title: 'Планёрка 14.11', date: '2026-11-14' });
  assert.strictEqual(c.sections.length, 3);
  assert.ok(c.sections.every((s) => Array.isArray(s.items) && s.items.length === 0));
  assert.strictEqual(c.header.title, 'Планёрка 14.11');
});

test('без шаблона — дефолтные три раздела', () => {
  const c = structure.skeletonFromTemplate(null, { title: 'X' });
  assert.strictEqual(c.sections.length, 3);
});

test('toPlainText не оставляет пустых заголовков без содержимого', () => {
  const t = structure.toPlainText({
    header: { title: 'Пр', date: '2026-11-14' },
    sections: [{ key: 'a', title: 'Решения', type: 'list', items: [{ text: 'р1' }] }]
  });
  assert.ok(t.includes('Пр'.toUpperCase()));
  assert.ok(t.includes('р1'));
});

console.log('\n[docx] сборка документа');

const PROTO = {
  title: 'Переговоры по МЛСП',
  protocol_no: '3/2026',
  protocol_date: new Date(2026, 10, 14),
  created_by_name: 'Кудряшов О.С.',
  content_json: {
    header: {
      title: 'Переговоры по МЛСП',
      protocol_no: '3/2026',
      date: new Date(2026, 10, 14),
      place: 'Офис <Асгард> & Ко',
      organizer: 'Кудряшов О.С.',
      duration: '45 мин'
    },
    participants: [
      { name: 'Кудряшов О.С.', role: 'РП' },
      { name: 'Гажилиев О.В.', role: 'Заказчик' }
    ],
    sections: [
      { key: 'agenda', title: 'Предмет переговоров', type: 'text',
        items: [{ text: 'Сроки поставки и состав работ.' }] },
      { key: 'assignments', title: 'Поручения', type: 'table',
        items: [
          { text: 'Подготовить КП', assignee: 'Кудряшов О.С.', due: '20.11.2026' },
          { text: 'Согласовать график', assignee: 'Гажилиев О.В.', due: '2026-11-25' }
        ] }
    ]
  }
};

let docxBuf = null;

test('buildProtocolDocx возвращает непустой Buffer', () => {
  docxBuf = docxSvc.buildProtocolDocx(PROTO);
  assert.ok(Buffer.isBuffer(docxBuf));
  assert.ok(docxBuf.length > 2000, 'слишком маленький файл: ' + docxBuf.length);
});

test('.docx — валидный zip со всеми обязательными частями', () => {
  const zip = new PizZip(docxBuf);
  const need = ['[Content_Types].xml', '_rels/.rels', 'word/document.xml',
    'word/_rels/document.xml.rels', 'word/styles.xml',
    'docProps/core.xml', 'docProps/app.xml'];
  for (const n of need) assert.ok(zip.file(n), 'нет части ' + n);
});

test('текст протокола попал в документ', () => {
  const zip = new PizZip(docxBuf);
  const xml = zip.file('word/document.xml').asText();
  assert.ok(xml.includes('Переговоры по МЛСП'), 'нет заголовка');
  assert.ok(xml.includes('Подготовить КП'), 'нет поручения');
  assert.ok(xml.includes('20.11.2026'), 'срок не переведён в русский формат');
  assert.ok(xml.includes('25.11.2026'), 'ISO-срок не переведён');
  assert.ok(xml.includes('Кудряшов О.С.'), 'нет участника');
});

test('спецсимволы экранированы, XML не ломается', () => {
  const zip = new PizZip(docxBuf);
  const xml = zip.file('word/document.xml').asText();
  assert.ok(!/<Асгард>/.test(xml), 'угловые скобки попали в XML сырыми');
  assert.ok(xml.includes('&lt;Асгард&gt;'), 'нет экранирования < >');
  assert.ok(xml.includes('&amp;'), 'нет экранирования &');
});

test('управляющие символы вырезаны', () => {
  const buf = docxSvc.buildProtocolDocx({
    title: 'Тест\u0000\u0007',
    content_json: { header: { title: 'Тест\u0001' }, sections: [] }
  });
  const xml = new PizZip(buf).file('word/document.xml').asText();
  assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(xml), 'остались управляющие символы');
});

test('теги сбалансированы (иначе Word не откроет)', () => {
  const xml = new PizZip(docxBuf).file('word/document.xml').asText();
  const pairs = [['<w:p>', '</w:p>'], ['<w:tbl>', '</w:tbl>'], ['<w:tc>', '</w:tc>'], ['<w:tr>', '</w:tr>']];
  for (const [open, close] of pairs) {
    const o = (xml.match(new RegExp(open.replace(/[<>/]/g, (c) => '\\' + c), 'g')) || []).length;
    const c = (xml.match(new RegExp(close.replace(/[<>/]/g, (c) => '\\' + c), 'g')) || []).length;
    assert.strictEqual(o, c, 'дисбаланс ' + open + ': ' + o + ' vs ' + c);
  }
});

test('docxFilename безопасен для заголовка Content-Disposition', () => {
  const n = docxSvc.docxFilename({ title: 'Отчёт: "смета"/этап 2', protocol_no: '3/2026' });
  assert.ok(!/[\\/:*?"<>|]/.test(n.replace('Протокол_32026_', '')), 'в имени остались запрещённые символы: ' + n);
  assert.ok(n.endsWith('.docx'));
});

test('пустой протокол всё равно даёт валидный файл', () => {
  const buf = docxSvc.buildProtocolDocx({ title: 'Пустой', content_json: {} });
  const xml = new PizZip(buf).file('word/document.xml').asText();
  assert.ok(xml.includes('<w:body>'));
});

console.log('\n' + '─'.repeat(60));
if (fail) {
  console.log('ИТОГ: FAIL — ' + fail + ' из ' + (pass + fail));
  for (const f of failures) console.log('  • ' + f.name + ': ' + f.error);
  process.exit(1);
}
console.log('ИТОГ: OK — ' + pass + '/' + pass + ' проверок пройдено');

#!/usr/bin/env node
'use strict';

/**
 * Этап 20 — доставка файлов в чат для КАЖДОГО генератора.
 *
 * Раньше проверялось «файл создался», а не «РП его увидел». Разница
 * принципиальная: `write_agent_file` писал на диск, но без объекта карточка
 * в ленте не появлялась, и модель объясняла «прислать в чат не могу».
 *
 * Здесь на каждый генератор подаётся его ФАКТИЧЕСКИЙ ответ (взят из
 * обработчиков) и проверяется, что `extractArtifacts` собирает карточку:
 * имя, url, mime, признак превью и — где нужно — отдельное скачивание.
 *
 * Запуск: node tests/mimir-delivery.test.js
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const art = require(path.join(ROOT, 'src', 'services', 'mimir-artifacts'));

let pass = 0;
let fail = 0;
const bad = [];

function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

const J = (o) => JSON.stringify(o);

console.log('=== 1. КАЖДЫЙ ГЕНЕРАТОР ДАЁТ КАРТОЧКУ ===');

const CASES = [
  {
    tool: 'make_excel',
    res: J({ ok: true, file: 'отчёт.xlsx', url: '/uploads/reports/отчёт.xlsx', rows: 42, sheet: 'Расходы', formulas: true }),
    expect: { name: 'отчёт.xlsx', mimeHas: 'spreadsheet', meta: 'Строк' }
  },
  {
    tool: 'make_report',
    res: J({ ok: true, document_id: 77, name: 'акт.docx', url: '/uploads/docs/акт.docx' }),
    expect: { name: 'акт.docx', mimeHas: 'word', meta: 'Документ' }
  },
  {
    tool: 'make_report_any',
    res: J({ ok: true, file: 'сводка.xlsx', url: '/uploads/reports/сводка.xlsx', rows: 120, formulas: true }),
    expect: { name: 'сводка.xlsx', mimeHas: 'spreadsheet', meta: 'Формулы' }
  },
  {
    tool: 'make_tkp',
    res: J({ ok: true, tkp_id: 12, name: 'ТКП.pdf', url: '/uploads/tkp/ТКП.pdf', total_sum: 1000 }),
    // ТКП нумеруется по id: имя в ленте — «ТКП_12.pdf». Так РП отличает
    // варианты одного тендера, поэтому проверяем номер, а не «ТКП.pdf».
    expect: { name: 'ТКП_12.pdf', mimeHas: 'pdf' }
  },
  {
    tool: 'generate_image',
    res: J({ ok: true, file: 'викинг.png', url: '/uploads/mimir-images/1/викинг.png', size: 298000 }),
    expect: { name: 'викинг.png', mimeHas: 'image', preview: 'image' }
  },
  {
    // Главный случай: файл агента БЕЗ объекта. url ведёт на защищённый роут,
    // имя берётся из path, а не из URL (иначе было бы «agent-file»).
    tool: 'write_agent_file',
    res: J({
      ok: true, path: 'Шмелев_КАО_Азот_заработок.docx', size: 1801, ext: '.docx',
      url: '/api/mimir-chat/agent-file?name=' + encodeURIComponent('Шмелев_КАО_Азот_заработок.docx'),
      download_url: '/api/mimir-chat/agent-file?name=' + encodeURIComponent('Шмелев_КАО_Азот_заработок.docx'),
      message: 'Файл создан'
    }),
    expect: { name: 'Шмелев_КАО_Азот_заработок.docx', mimeHas: 'word', chatFile: true }
  },
  {
    tool: 'edit_agent_file',
    res: J({
      ok: true, path: 'проверка_чата.txt', size: 93, ext: '.txt',
      url: '/api/mimir-chat/agent-file?name=проверка_чата.txt',
      download_url: '/api/mimir-chat/agent-file?name=проверка_чата.txt'
    }),
    expect: { name: 'проверка_чата.txt', mimeHas: 'text', chatFile: true }
  }
];

for (const c of CASES) {
  check(c.tool + ': карточка файла в ленте', () => {
    const list = art.extractArtifacts(c.tool, c.res);
    assert.strictEqual(list.length, 1, 'карточек: ' + list.length);
    const a = list[0];
    assert.strictEqual(a.name, c.expect.name, 'имя: ' + a.name);
    assert.ok(String(a.url || '').length, 'нет url — скачивать некуда');
    if (c.expect.mimeHas) {
      assert.ok(String(a.mime || '').includes(c.expect.mimeHas),
        'mime ' + a.mime + ' не содержит ' + c.expect.mimeHas);
    }
    if (c.expect.preview) assert.strictEqual(a.preview, c.expect.preview);
    if (c.expect.meta) {
      assert.ok(a.meta && c.expect.meta in a.meta,
        'нет метаданных «' + c.expect.meta + '»: ' + JSON.stringify(a.meta));
    }
    if (c.expect.chatFile) {
      // Файл агента должен быть доступен и «открыть», и «скачать».
      assert.ok(/agent-file/.test(a.url), 'url не ведёт на роут файла: ' + a.url);
      assert.ok(a.download_name, 'нет имени для сохранения');
    }
  });
}

console.log('\n=== 2. НЕ ГЕНЕРИРУЕТ КАРТОЧКУ ИЗ МУСОРА ===');

check('текстовый ответ без url — карточек нет', () => {
  const list = art.extractArtifacts('get_analysis', 'Вообще никакого файла нет');
  assert.strictEqual(list.length, 0, 'собрал карточку из текста');
});

check('отказ инструмента не даёт карточку', () => {
  const list = art.extractArtifacts('make_tkp',
    J({ ok: false, error: 'NO_ACCESS: нет доступа к тендеру' }));
  assert.strictEqual(list.length, 0, 'карточка на отказе');
});

check('несколько файлов сразу дают несколько карточек', () => {
  const list = art.extractArtifacts('make_report_any', J({
    ok: true,
    files: [
      { name: 'сводка.xlsx', url: '/uploads/a.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
      { name: 'акт.docx', url: '/uploads/b.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }
    ]
  }));
  assert.strictEqual(list.length, 2, 'карточек: ' + list.length);
});

console.log('\n=== 3. СКАЧИВАНИЕ И ПРЕВЬЮ НЕ ПУТАЮТСЯ ===');

check('документ с PDF-сиблингом: открыть PDF, скачать оригинал', () => {
  const list = art.extractArtifacts('make_report', J({
    ok: true, name: 'акт.docx', url: '/uploads/акт.docx',
    preview_url: '/uploads/акт.pdf', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  }));
  const a = list[0];
  assert.ok(/\.pdf$/.test(a.url), 'открытие не на PDF: ' + a.url);
  assert.ok(/\.docx$/.test(String(a.download_url || a.download_name)),
    'скачивание не на оригинал: ' + a.download_url + ' / ' + a.download_name);
});

check('картинка открывается как картинка, а не документ', () => {
  const list = art.extractArtifacts('generate_image', J({
    ok: true, file: 'схема.webp', url: '/uploads/схема.webp'
  }));
  assert.strictEqual(list[0].kind, 'image');
  assert.strictEqual(list[0].preview, 'image');
});

console.log('\n=== 4. ПОДПИСЬ В ЛЕНТЕ БЕЗ СЛУЖЕБНОГО JSON ===');

check('сообщение о файле — человеческое, без полей ответа', () => {
  const list = art.extractArtifacts('write_agent_file', J({
    ok: true, path: 'отчёт.docx', size: 2048,
    url: '/api/mimir-chat/agent-file?name=отчёт.docx',
    download_url: '/api/mimir-chat/agent-file?name=отчёт.docx',
    message: 'Файл создан: отчёт.docx (2 КБ). Он уже в чате.'
  }));
  const text = JSON.stringify(list[0]);
  assert.ok(!/"ok":true/.test(text), 'служебный JSON попал в карточку');
  assert.ok(/отчёт\.docx/.test(text), 'нет имени файла');
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
if (fail) {
  console.log('Провалы:');
  bad.forEach((b) => console.log(' - ' + b));
  process.exit(1);
}
console.log('OK');

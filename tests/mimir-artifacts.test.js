'use strict';
/**
 * Тест контракта артефактов (этап 15).
 *
 * Дефект, который закрывает модуль: инструменты Мимира файлы создавали, а чат
 * их не показывал. Фронт угадывал карточку по трём маркерам (`preview_url`,
 * `tkp_id`, `letter_id`), поэтому make_excel / make_report / make_report_any /
 * write_agent_file проходили мимо, и модель пересказывала путь словами.
 *
 * Здесь проверяется, что ЛЮБАЯ из реальных форм ответа даёт артефакт, а отказ
 * не даёт ничего.
 *
 * Запуск: node tests/mimir-artifacts.test.js
 */
const assert = require('assert');
const {
  extractArtifacts, extractBlocks, normalizeBlock,
  previewOf, mimeOf, nameFromUrl,
} = require('../src/services/mimir-artifacts');

let pass = 0, fail = 0;
const fails = [];
function ok(name, fn) {
  try { fn(); console.log('  PASS ' + name); pass++; }
  catch (e) { console.log('  FAIL ' + name + ' — ' + e.message); fails.push(name); fail++; }
}

const J = (o) => JSON.stringify(o);

console.log('\n1. Шесть реальных форм ответа дают артефакт');

ok('make_excel → Excel с живыми формулами', () => {
  const a = extractArtifacts('make_excel', J({
    ok: true, file: 'smeta_20261201.xlsx',
    url: '/uploads/tenders/1/smeta_20261201.xlsx',
    rows: 42, sheet: 'Смета', formulas: true, message: 'Excel создан'
  }));
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].preview, 'excel');
  assert.strictEqual(a[0].name, 'smeta_20261201.xlsx');
  assert.strictEqual(a[0].meta['Строк'], '42');
  assert.strictEqual(a[0].meta['Формулы'], 'живые');
});

ok('make_report → Word-документ', () => {
  const a = extractArtifacts('make_report', J({
    ok: true, document_id: 99, name: 'report.docx',
    url: '/uploads/tenders/1/report.docx'
  }));
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].preview, 'doc');
});

ok('send_letter → PDF для показа + DOCX для правки', () => {
  const a = extractArtifacts('send_letter', J({
    ok: true, letter_id: 283, number: 'АС-2026-11-212',
    preview_url: '/api/letter/283/render/pdf',
    word_url: '/api/letter/283/render/docx',
    sent: true, to_email: 'a@b.ru'
  }));
  assert.strictEqual(a.length, 2, 'должно быть два файла');
  assert.strictEqual(a[0].preview, 'pdf');
  assert.strictEqual(a[1].preview, 'doc');
  assert.strictEqual(a[0].meta['Номер'], 'АС-2026-11-212');
  assert.strictEqual(a[0].meta['Отправлено'], 'да');
});

ok('make_tkp → PDF по id', () => {
  const a = extractArtifacts('make_tkp', J({
    ok: true, tkp_id: 3136, total_sum: 100000, final_sum: 122000
  }));
  assert.strictEqual(a.length, 1);
  assert.ok(a[0].url.includes('3136'));
  assert.strictEqual(a[0].preview, 'pdf');
});

ok('preview_tkp → POST-рендер, помечен как post', () => {
  const a = extractArtifacts('preview_tkp', J({
    preview: true, url: '/api/tkp/preview-pdf', body: { x: 1 }, summary: 'позиций 5'
  }));
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].post, true);
  assert.ok(a[0].body);
});

ok('generate_image → картинка', () => {
  const a = extractArtifacts('generate_image', J({
    ok: true, file: 'img_1.png', url: '/uploads/mimir-images/1/img_1.png', size: 1000004
  }));
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].preview, 'image');
  assert.strictEqual(a[0].size, 1000004);
});

console.log('\n2. Отказы артефактов НЕ дают');

ok('make_report_any с нельзя: → пусто', () => {
  const a = extractArtifacts('make_report_any', J({
    ok: false, error: 'нельзя: произвольные отчёты доступны руководителю ТО'
  }));
  assert.strictEqual(a.length, 0);
});

ok('пустой ответ → пусто', () => {
  assert.strictEqual(extractArtifacts('make_excel', '').length, 0);
  assert.strictEqual(extractArtifacts('make_excel', 'не удалось: генератор упал').length, 0);
});

ok('не-JSON текст → пусто', () => {
  assert.strictEqual(extractArtifacts('make_excel', 'Excel создан в карточке').length, 0);
});

ok('JSON без url → пусто (нечего открывать)', () => {
  assert.strictEqual(extractArtifacts('get_smeta', J({ ok: true, total: 100 })).length, 0);
});

console.log('\n3. Несколько файлов сразу');

ok('{files:[...]} → все карточки', () => {
  const a = extractArtifacts('make_forms', J({
    files: [
      { name: 'a.pdf', url: '/uploads/a.pdf' },
      { name: 'b.xlsx', url: '/uploads/b.xlsx' }
    ]
  }));
  assert.strictEqual(a.length, 2);
  assert.strictEqual(a[0].preview, 'pdf');
  assert.strictEqual(a[1].preview, 'excel');
});

console.log('\n4. Определение типа и имени');

ok('previewOf по расширению', () => {
  assert.strictEqual(previewOf('a.pdf'), 'pdf');
  assert.strictEqual(previewOf('a.xlsx'), 'excel');
  assert.strictEqual(previewOf('a.docx'), 'doc');
  assert.strictEqual(previewOf('a.jpg'), 'image');
  assert.strictEqual(previewOf('a.zip'), 'none');
});

ok('previewOf по mime, когда расширения нет', () => {
  assert.strictEqual(previewOf('file', 'application/pdf'), 'pdf');
  assert.strictEqual(previewOf('file', 'image/png'), 'image');
});

ok('mimeOf', () => {
  assert.strictEqual(mimeOf('a.pdf'), 'application/pdf');
  assert.strictEqual(mimeOf('a.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
});

ok('nameFromUrl декодирует кириллицу', () => {
  const n = nameFromUrl('/uploads/mail/%D0%9F%D0%B8%D1%81%D1%8C%D0%BC%D0%BE.pdf');
  assert.strictEqual(n, 'Письмо.pdf');
});

ok('дедупликация: письмо с одним preview_url не даёт два pdf', () => {
  const a = extractArtifacts('send_letter', J({
    ok: true, letter_id: 1, number: 'X', preview_url: '/api/letter/1/render/pdf'
  }));
  assert.strictEqual(a.length, 1, 'второго pdf быть не должно');
});

console.log('\n5. Rich-блоки (пакет D)');

ok('preview_calc.table → type:table', () => {
  const b = extractBlocks('preview_calc', J({
    ok: true,
    table: {
      columns: ['Показатель', 'Сейчас', 'Если так'],
      rows: [['Себестоимость', '100', '120'], ['Маржа, %', '25', '30']]
    }
  }));
  assert.strictEqual(b.length, 1);
  assert.strictEqual(b[0].type, 'table');
  assert.strictEqual(b[0].columns.length, 3);
  assert.strictEqual(b[0].rows.length, 2);
});

ok('diff_customer_xlsx.table → table', () => {
  const b = extractBlocks('diff_customer_xlsx', J({
    ok: true,
    table: { columns: ['Статус', 'Имя'], rows: [['ok', 'труба']] }
  }));
  assert.strictEqual(b[0].type, 'table');
  assert.strictEqual(b[0].rows[0][0], 'ok');
});

ok('явный chart + gantt + mermaid', () => {
  const b = extractBlocks('make_report_any', J({
    ok: true,
    blocks: [
      { type: 'chart', chartType: 'bar', labels: ['A', 'B'], series: [{ name: 'x', values: [1, 2] }] },
      { type: 'gantt', tasks: [{ name: 'этап', start: '2026-01-01', end: '2026-01-10' }] },
      { type: 'mermaid', code: 'flowchart LR\n  A-->B' }
    ]
  }));
  assert.strictEqual(b.length, 3);
  assert.strictEqual(b[0].type, 'chart');
  assert.strictEqual(b[0].chartType, 'bar');
  assert.strictEqual(b[1].type, 'gantt');
  assert.strictEqual(b[2].type, 'mermaid');
});

ok('rows:number (make_report_any) НЕ даёт таблицу', () => {
  const b = extractBlocks('make_report_any', J({
    ok: true, url: '/x.xlsx', columns: ['a', 'b'], rows: 42
  }));
  assert.strictEqual(b.length, 0);
});

ok('ok:false → блоков нет', () => {
  assert.strictEqual(extractBlocks('preview_calc', J({ ok: false, error: 'x' })).length, 0);
});

ok('normalizeBlock режет HTML-опасность до строк', () => {
  const n = normalizeBlock({
    type: 'table',
    columns: ['<script>'],
    rows: [['<img onerror=1>']]
  });
  assert.strictEqual(n.columns[0], '<script>');
  assert.strictEqual(n.rows[0][0], '<img onerror=1>');
  // Экранирование — на фронте через esc()/React text; здесь только строки.
});

console.log('\n──────────────────────────────────────');
console.log(`PASS ${pass} / FAIL ${fail}`);
if (fail) { console.log('Провалы: ' + fails.join('; ')); process.exit(1); }

'use strict';

/**
 * Извлечение текста из файлов для протоколов.
 *
 * Проверяем ровно те случаи, на которых ломается реальная работа:
 *   • UTF-8 с BOM и без;
 *   • cp1251 — у заказчиков до сих п��р встречается;
 *   • .docx, собранный нами же;
 *   • пустой файл должен дать 400, а не 500;
 *   • неподдерживаемый формат — 415 с понятным текстом;
 *   • обрезка длинного текста помечается флагом, а не молчит.
 *
 * Запуск: node tests/protocols/extract.test.js
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const { extractText, decodeSmart, normalizeText, extOf } = require(path.join(ROOT, 'src/services/protocol-extract'));
const { buildProtocolDocx } = require(path.join(ROOT, 'src/services/protocol-docx'));

let pass = 0;
let fail = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log('  PASS ' + name);
  } catch (e) {
    fail++;
    failures.push({ name, error: e.message });
    console.log('  FAIL ' + name + ' — ' + e.message);
  }
}

async function expectError(fn, status) {
  try {
    await fn();
  } catch (e) {
    assert.strictEqual(e.statusCode, status, 'ожидали ' + status + ', получили ' + e.statusCode + ' (' + e.message + ')');
    return e;
  }
  throw new Error('ожидали ошибку ' + status + ', её не было');
}

(async () => {
  console.log('\n[decode] кодировки');

  await test('UTF-8 без BOM читается как есть', () => {
    const buf = Buffer.from('Протокол совещания', 'utf8');
    assert.strictEqual(decodeSmart(buf), 'Протокол совещания');
  });

  await test('UTF-8 с BOM не оставляет BOM в тексте', () => {
    const buf = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('Текст', 'utf8')]);
    const out = decodeSmart(buf);
    assert.strictEqual(out, 'Текст');
    assert.ok(!out.includes('\uFEFF'));
  });

  await test('cp1251 распознаётся и перекодируется (не U+FFFD)', () => {
    const iconv = require(path.join(ROOT, 'node_modules/iconv-lite'));
    const buf = iconv.encode('Совещание по объекту', 'win1251');
    const out = decodeSmart(buf);
    assert.strictEqual(out, 'Совещание по объекту');
    assert.ok(!out.includes('\uFFFD'), 'остались битые символы');
  });

  console.log('\n[normalize] текст');

  await test('CRLF → LF', () => {
    assert.strictEqual(normalizeText('а\r\nб\r\n'), 'а\nб');
  });

  await test('три и более пустых строки схлопываются в две', () => {
    assert.strictEqual(normalizeText('а\n\n\n\n\nб'), 'а\n\nб');
  });

  await test('пустые символы по краям срезаются', () => {
    assert.strictEqual(normalizeText('   текст  \n\n'), 'текст');
  });

  console.log('\n[ext] расширения');

  await test('extOf понимает верхний регистр и путь', () => {
    assert.strictEqual(extOf('Заметки.DOCX'), '.docx');
    assert.strictEqual(extOf('C:\\папка\\файл.TXT'), '.txt');
    assert.strictEqual(extOf('безрасширения'), '');
  });

  console.log('\n[extract] файлы');

  await test('.txt читается', async () => {
    const buf = Buffer.from('Совещание 14 ноября. Решили поставить до 15 декабря.', 'utf8');
    const out = await extractText({ buffer: buf, filename: 'notes.txt' });
    assert.ok(out.text.includes('15 декабря'));
    assert.strictEqual(out.ext, '.txt');
    assert.strictEqual(out.truncated, false);
  });

  await test('.md читается', async () => {
    const buf = Buffer.from('# Протокол\n\n- пункт', 'utf8');
    const out = await extractText({ buffer: buf, filename: 'p.md' });
    assert.ok(out.text.includes('пункт'));
  });

  await test('.docx читается через mammoth', async () => {
    const docx = buildProtocolDocx({
      title: 'Протокол для извлечения',
      content_json: {
        header: { title: 'Протокол для извлечения', date: '2026-11-14' },
        sections: [{ key: 'd', title: 'Решения', type: 'list', items: [{ text: 'Утвердили смету этапа два' }] }]
      }
    });
    const out = await extractText({ buffer: docx, filename: 'proto.docx' });
    assert.ok(out.text.includes('Утвердили смету этапа два'), 'текст поручения не извлёкся');
    assert.strictEqual(out.ext, '.docx');
  });

  await test('пустой файл → 400, а не 500', async () => {
    const e = await expectError(() => extractText({ buffer: Buffer.alloc(0), filename: 'empty.txt' }), 400);
    assert.ok(/пуст/i.test(e.message));
  });

  await test('файл без расширения → 415', async () => {
    const e = await expectError(
      () => extractText({ buffer: Buffer.from('abc'), filename: 'noext' }), 415
    );
    assert.ok(/не поддерживается/i.test(e.message));
  });

  await test('.doc (старый формат) → 415 с подсказкой про .docx', async () => {
    const e = await expectError(
      () => extractText({ buffer: Buffer.from('abc'), filename: 'old.doc' }), 415
    );
    assert.ok(/docx/i.test(e.message), 'нет подсказки пересохранить в .docx');
  });

  await test('.exe → 415', async () => {
    await expectError(() => extractText({ buffer: Buffer.from('MZ'), filename: 'virus.exe' }), 415);
  });

  await test('файл без текста (только картинка в .docx) → 422, не пустой протокол', async () => {
    // .docx, из которого mammoth не вытащит текста: наш пустой протокол даёт
    // минимум подписи, поэтому берём бинарный мусор с валидным расширением.
    const PizZip = require(path.join(ROOT, 'node_modules/pizzip'));
    const zip = new PizZip();
    zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
    zip.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body></w:body></w:document>');
    const buf = zip.generate({ type: 'nodebuffer' });
    await expectError(() => extractText({ buffer: buf, filename: 'blank.docx' }), 422);
  });

  await test('слишком большой файл → 413', async () => {
    const big = Buffer.alloc(26 * 1024 * 1024, 0x41);
    const e = await expectError(() => extractText({ buffer: big, filename: 'huge.txt' }), 413);
    assert.ok(/25 МБ/.test(e.message));
  });

  await test('длинный текст обрезается с флагом truncated', async () => {
    const long = 'а'.repeat(410000);
    const out = await extractText({ buffer: Buffer.from(long, 'utf8'), filename: 'long.txt' });
    assert.strictEqual(out.truncated, true);
    assert.strictEqual(out.chars, 400000);
  });

  console.log('\n' + '─'.repeat(60));
  if (fail) {
    console.log('ИТОГ: FAIL — ' + fail + ' из ' + (pass + fail));
    for (const f of failures) console.log('  • ' + f.name + ': ' + f.error);
    process.exit(1);
  }
  console.log('ИТОГ: OK — ' + pass + '/' + pass + ' проверок пройдено');
})();

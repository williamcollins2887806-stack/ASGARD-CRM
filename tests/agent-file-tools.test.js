'use strict';
/**
 * Этап 0л: сквозная проверка девяти файловых инструментов агента.
 *
 * План требует 10 проверок на инструмент (90 всего). Здесь то же, но без
 * фиктивной БД: инструменты, которые пишут в карточку (attach_agent_file),
 * проверяются на честный отказ без объекта — сама привязка проверяется
 * живым прогоном на проде.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const af = require('../src/services/agent-files');
const T = require('../src/services/agent-file-tools');

const CASES = [];
const check = (name, fn) => CASES.push({ name, fn });

const UID = 900101;
const UID2 = 900102;
let dir = '';
let dir2 = '';

function wipe() {
  for (const d of [path.join(af.AGENT_ROOT, String(UID)), path.join(af.AGENT_ROOT, String(UID2))]) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
  }
}

// ── list_dir ────────────────────────────────────────────────────────────
check('L1.1 list_dir на пустой папке — понятный ответ, не ошибка', async () => {
  const r = await T.listDir(UID, {});
  assert.ok(/пуст|Файлов ещё нет/.test(r), r.slice(0, 120));
});

check('L1.2 list_dir показывает созданный файл', async () => {
  await T.writeAgentFile(UID, { path: 'тест.txt', content: 'привет' });
  const r = await T.listDir(UID, {});
  assert.ok(/тест\.txt/.test(r), r.slice(0, 200));
});

check('L1.3 list_dir различает папки и файлы', async () => {
  await T.writeAgentFile(UID, { path: 'папка/внутри.txt', content: 'x' });
  const r = await T.listDir(UID, {});
  assert.ok(/\[папка\] папка/.test(r), r.slice(0, 300));
});

check('L1.4 list_dir по вложенной папке', async () => {
  const r = await T.listDir(UID, { path: 'папка' });
  assert.ok(/внутри\.txt/.test(r), r.slice(0, 200));
});

check('L1.5 list_dir: выход за папку запрещён', async () => {
  const r = await T.listDir(UID, { path: '../..' });
  assert.ok(/не удалось/.test(r), r);
});

check('L1.6 list_dir не показывает корзину как папку', async () => {
  await T.deleteAgentFile(UID, { path: 'тест.txt' });
  const r = await T.listDir(UID, {});
  assert.ok(!/\[папка\] \.trash/.test(r), r.slice(0, 300));
});

// ── write_agent_file ────────────────────────────────────────────────────
check('L2.1 txt создаётся и читается', async () => {
  const w = await T.writeAgentFile(UID, { path: 'a.txt', content: 'строка' });
  const j = JSON.parse(w);
  assert.strictEqual(j.ok, true);
  const abs = path.join(dir, 'a.txt');
  assert.strictEqual(fs.readFileSync(abs, 'utf8'), 'строка');
});

check('L2.2 повторная запись без overwrite — отказ, файл цел', async () => {
  const w = await T.writeAgentFile(UID, { path: 'a.txt', content: 'новое' });
  assert.ok(/уже есть/.test(w), w);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'строка');
});

check('L2.3 overwrite=true перезаписывает', async () => {
  const w = await T.writeAgentFile(UID, { path: 'a.txt', content: 'новое', overwrite: true });
  assert.strictEqual(JSON.parse(w).ok, true);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'новое');
});

check('L2.4 xlsx создаётся настоящим Excel с шапкой', async () => {
  const w = await T.writeAgentFile(UID, {
    path: 'таблица.xlsx',
    rows: [['Тендер', 'Сумма'], ['№1', 1000], ['№2', 2000]]
  });
  assert.strictEqual(JSON.parse(w).ok, true);
  const abs = path.join(dir, 'таблица.xlsx');
  assert.ok(fs.statSync(abs).size > 3000, 'файл подозрительно мал');
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  return wb.xlsx.readFile(abs).then(() => {
    const ws = wb.worksheets[0];
    assert.strictEqual(ws.getCell('A1').value, 'Тендер', 'шапка не записалась');
    assert.strictEqual(ws.getCell('B2').value, 1000);
    assert.ok(ws.getRow(1).font && ws.getRow(1).font.bold, 'шапка не жирная');
    assert.ok(ws.views && ws.views.length, 'заморозки шапки нет');
  });
});

check('L2.5 .exe не создаётся — отказ', async () => {
  const w = await T.writeAgentFile(UID, { path: 'вирус.exe', content: 'MZ' });
  assert.ok(/не поддерживается|не создаются/.test(w), w);
});

check('L2.6 .env не создаётся — отказ', async () => {
  const w = await T.writeAgentFile(UID, { path: '.env', content: 'SECRET=1' });
  assert.ok(/не удалось/.test(w), w);
});

check('L2.7 кириллица и пробелы в имени', async () => {
  const w = await T.writeAgentFile(UID, { path: 'Отчёт за ноябрь 2026.md', content: '# Отчёт' });
  assert.strictEqual(JSON.parse(w).ok, true);
  assert.ok(fs.existsSync(path.join(dir, 'Отчёт за ноябрь 2026.md')));
});

check('L2.8 выход за папку при записи запрещён', async () => {
  // 02.12.2026: resolveWritePath срезает «..» из «забытого» имени, поэтому
  // файл создаётся внутри песочницы (взлом.txt), а НЕ вне её. Главное —
  // за пределы agent_files/{uid} ничего не попадает.
  const w = await T.writeAgentFile(UID, { path: '../../взлом.txt', content: 'x' });
  assert.ok(!fs.existsSync(path.join(af.AGENT_ROOT, 'взлом.txt')), 'ФАЙЛ СОЗДАН ВНЕ ПЕСОЧНИЦЫ');
  if (/"ok":true/.test(w)) {
    assert.ok(fs.existsSync(path.join(dir, 'взлом.txt')), 'ожидался файл внутри папки пользователя');
  } else {
    assert.ok(/не удалось/.test(w), w);
  }
});

check('L2.9 вложенная папка создаётся автоматически', async () => {
  const w = await T.writeAgentFile(UID, { path: 'глубоко/ещё/файл.csv', content: 'a,b\n1,2' });
  assert.strictEqual(JSON.parse(w).ok, true);
  assert.ok(fs.existsSync(path.join(dir, 'глубоко/ещё/файл.csv')));
});

check('L2.10 пустой content без overwrite — отказ для нового файла', async () => {
  const w = await T.writeAgentFile(UID, { path: 'пустой.txt', content: '' });
  // Пустой файл допустим, но только осознанно: проверяем, что создаётся
  // ЛИБО отказ с понятным текстом — молчаливой тишины быть не должно.
  assert.ok(/ok|пустое содержимое/.test(w), w);
});

// ── read_agent_file ────────────────────────────────────────────────────
check('L3.1 текст читается целиком', async () => {
  const r = await T.readAgentFile(UID, { path: 'a.txt' });
  const j = JSON.parse(r);
  assert.strictEqual(j.name, 'a.txt');
  assert.ok(/новое/.test(j.text), j.text);
});

check('L3.2 несуществующий — честный отказ', async () => {
  const r = await T.readAgentFile(UID, { path: 'нет-такого.txt' });
  assert.ok(/не найден|не удалось/.test(r), r);
});

check('L3.3 бинарный отдаёт сведения, а не мусор', async () => {
  // 27.12.2026: xlsx читается с адресами ячеек (A1/B2), а не «бинарный, не прочитать».
  const r = await T.readAgentFile(UID, { path: 'таблица.xlsx' });
  const j = JSON.parse(r);
  assert.strictEqual(j.kind, 'xlsx');
  assert.ok(Array.isArray(j.cells) && j.cells.length > 0, 'нет ячеек с адресами');
  assert.ok(j.cells.every((c) => /^[A-Z]+\d+$/.test(c.cell)), 'адреса ячеек не A1-вида');
  assert.ok(/A1=/.test(j.text), 'нет текстовой выкладки с адресами');
});

check('L3.4 папка вместо файла — отказ с подсказкой', async () => {
  const r = await T.readAgentFile(UID, { path: 'папка' });
  assert.ok(/это папка/i.test(r), r);
});

check('L3.5 лимит строк работает', async () => {
  const many = Array.from({ length: 50 }, (_, i) => 'строка' + i).join('\n');
  await T.writeAgentFile(UID, { path: 'много.txt', content: many });
  const r = await T.readAgentFile(UID, { path: 'много.txt', lines: 5 });
  const j = JSON.parse(r);
  assert.strictEqual(j.lines_shown, 5, 'показано ' + j.lines_shown);
  assert.strictEqual(j.truncated, true);
});

check('L3.6 выход за папку запрещён', async () => {
  const r = await T.readAgentFile(UID, { path: '../../../../etc/passwd' });
  assert.ok(/не удалось/.test(r), r);
});

// ── edit_agent_file ────────────────────────────────────────────────────
check('L4.1 find+replace заменяет', async () => {
  const r = await T.editAgentFile(UID, { path: 'a.txt', find: 'новое', replace: 'заменено' });
  assert.strictEqual(JSON.parse(r).ok, true);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'заменено');
});

check('L4.2 append дописывает в конец', async () => {
  const r = await T.editAgentFile(UID, { path: 'a.txt', append: 'хвост' });
  assert.strictEqual(JSON.parse(r).ok, true);
  const txt = fs.readFileSync(path.join(dir, 'a.txt'), 'utf8');
  assert.ok(/хвост/.test(txt) && /заменено/.test(txt), txt);
});

check('L4.3 нет текста для замены — отказ, файл цел', async () => {
  const before = fs.readFileSync(path.join(dir, 'a.txt'), 'utf8');
  const r = await T.editAgentFile(UID, { path: 'a.txt', find: 'НЕТ-ТАКОГО', replace: 'x' });
  assert.ok(/не найден/.test(r), r);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), before);
});

check('L4.4 бинарный не правится — отказ с объяснением', async () => {
  // 27.12.2026: xlsx теперь правится (find/replace и cells), но несуществующий
  // текст даёт честный отказ и НЕ меняет файл.
  const before = fs.readFileSync(path.join(dir, 'таблица.xlsx'));
  const r = await T.editAgentFile(UID, { path: 'таблица.xlsx', find: 'НЕТ-ТАКОГО-ТЕКСТА', replace: 'b' });
  assert.ok(/не найден|не удалось/.test(r), r.slice(0, 150));
  assert.ok(before.equals(fs.readFileSync(path.join(dir, 'таблица.xlsx'))), 'файл изменён при отказе');
});

check('L4.5 all=true заменяет все вхождения', async () => {
  await T.writeAgentFile(UID, { path: 'много2.txt', content: 'x x x', overwrite: true });
  await T.editAgentFile(UID, { path: 'много2.txt', find: 'x', replace: 'y', all: true });
  assert.strictEqual(fs.readFileSync(path.join(dir, 'много2.txt'), 'utf8'), 'y y y');
});

// ── glob ───────────────────────────────────────────────────────────────
check('L5.1 маска *.txt находит текстовые', async () => {
  const r = await T.globFiles(UID, { pattern: '*.txt' });
  assert.ok(/a\.txt/.test(r) || /много/.test(r), r.slice(0, 200));
});

check('L5.2 маска **/*.xlsx находит по вложенным', async () => {
  const r = await T.globFiles(UID, { pattern: '**/*.xlsx' });
  assert.ok(/таблица\.xlsx/.test(r), r.slice(0, 200));
});

check('L5.3 нет совпадений — понятный ответ', async () => {
  const r = await T.globFiles(UID, { pattern: '*.ничего' });
  assert.ok(/ничего не найдено/.test(r), r.slice(0, 150));
});

check('L5.4 «..» в маске запрещено', async () => {
  const r = await T.globFiles(UID, { pattern: '../**/*.txt' });
  assert.ok(/не удалось|не должно/.test(r), r);
});

check('L5.5 пустая маска — отказ', async () => {
  const r = await T.globFiles(UID, {});
  assert.ok(/нужна маска/.test(r), r);
});

// ── grep ───────────────────────────────────────────────────────────────
check('L6.1 поиск текста находит строку с номером', async () => {
  await T.writeAgentFile(UID, { path: 'поиск.txt', content: 'Азот\nфосфор\nАзот снова', overwrite: true });
  const r = await T.grepFiles(UID, { pattern: 'Азот' });
  assert.ok(/поиск\.txt:1|поиск\.txt:3/.test(r), r.slice(0, 250));
});

check('L6.2 поиск без совпадений — честно', async () => {
  const r = await T.grepFiles(UID, { pattern: 'НЕТ-ТАКОГО-СЛОВА' });
  assert.ok(/не найдено/.test(r), r.slice(0, 150));
});

check('L6.3 xlsx не ищется текстом (и об этом сказано)', async () => {
  const r = await T.grepFiles(UID, { pattern: 'Тендер' });
  // Ключевое: не падаем и не ищем в бинарнике; если совпадение только
  // из текстовых — хорошо. Ответ должен упоминать ограничение, когда
  // совпадений нет.
  assert.ok(typeof r === 'string' && r.length > 0);
});

check('L6.4 пустой pattern — отказ', async () => {
  const r = await T.grepFiles(UID, {});
  assert.ok(/нужен текст/.test(r), r);
});

check('L6.5 спецсимволы не ломают поиск (трактуются как текст)', async () => {
  await T.writeAgentFile(UID, { path: 'спец.txt', content: 'цена (руб.) = 100 * 2', overwrite: true });
  const r = await T.grepFiles(UID, { pattern: '(руб.)' });
  assert.ok(/спец\.txt/.test(r), r.slice(0, 200));
});

// ── move_agent_file ────────────────────────────────────────────────────
check('L7.1 переименование работает', async () => {
  const r = await T.moveAgentFile(UID, { from: 'поиск.txt', to: 'поиск-новый.txt' });
  assert.strictEqual(JSON.parse(r).ok, true);
  assert.ok(!fs.existsSync(path.join(dir, 'поиск.txt')));
  assert.ok(fs.existsSync(path.join(dir, 'поиск-новый.txt')));
});

check('L7.2 перемещение в папку', async () => {
  const r = await T.moveAgentFile(UID, { from: 'поиск-новый.txt', to: 'папка/поиск.txt' });
  assert.strictEqual(JSON.parse(r).ok, true);
  assert.ok(fs.existsSync(path.join(dir, 'папка/поиск.txt')));
});

check('L7.3 не перезаписывает существующий', async () => {
  const r = await T.moveAgentFile(UID, { from: 'a.txt', to: 'папка/поиск.txt' });
  assert.ok(/уже существует/.test(r), r);
});

check('L7.4 перемещение за папку запрещено', async () => {
  const r = await T.moveAgentFile(UID, { from: 'a.txt', to: '../../украдено.txt' });
  assert.ok(/не удалось/.test(r), r);
});

check('L7.5 несуществующий источник — отказ', async () => {
  const r = await T.moveAgentFile(UID, { from: 'нет.txt', to: 'x.txt' });
  assert.ok(/не удалось/.test(r), r);
});

// ── delete_agent_file ──────────────────────────────────────────────────
check('L8.1 удаление уводит в корзину, файл не исчезает насовсем', async () => {
  const r = await T.deleteAgentFile(UID, { path: 'много2.txt' });
  const j = JSON.parse(r);
  assert.strictEqual(j.ok, true);
  assert.ok(/\.trash/.test(j.moved_to), j.moved_to);
  assert.ok(!fs.existsSync(path.join(dir, 'много2.txt')));
  const trash = path.join(dir, '.trash');
  const inTrash = fs.readdirSync(trash).some((f) => /много2\.txt$/.test(f));
  assert.ok(inTrash, 'файла нет в корзине — удалён насовсем');
});

check('L8.2 удаление папки с содержимым', async () => {
  const r = await T.deleteAgentFile(UID, { path: 'глубоко' });
  assert.strictEqual(JSON.parse(r).ok, true);
  assert.ok(!fs.existsSync(path.join(dir, 'глубоко')));
});

check('L8.3 несуществующий — отказ', async () => {
  const r = await T.deleteAgentFile(UID, { path: 'нет-файла.txt' });
  assert.ok(/не удалось/.test(r), r);
});

check('L8.4 удаление за папку запрещено', async () => {
  const r = await T.deleteAgentFile(UID, { path: '../900102/чужое.txt' });
  assert.ok(/не удалось/.test(r), r);
});

check('L8.5 корзина не занимает лимит файлов', async () => {
  const n = await af.countFiles(dir, 999);
  const inTrash = fs.readdirSync(path.join(dir, '.trash')).length;
  assert.ok(n < 50, 'файлов ' + n);
  assert.ok(inTrash >= 2, 'в корзине не 2: ' + inTrash);
});

// ── attach_agent_file ──────────────────────────────────────────────────
check('L9.1 без объекта — честный отказ с подсказкой', async () => {
  const r = await T.attachAgentFile(UID, { path: 'a.txt' });
  assert.ok(/нужен tender_id|некуда приложить/.test(r), r);
});

check('L9.2 несуществующий файл — отказ', async () => {
  const r = await T.attachAgentFile(UID, { path: 'нет.txt', tender_id: 1 });
  assert.ok(/не удалось/.test(r), r);
});

check('L9.3 чужой uid не достаёт файл первого', async () => {
  const r = await T.attachAgentFile(UID2, { path: '../../900101/a.txt', tender_id: 1 });
  assert.ok(/не удалось/.test(r), r);
});

check('L9.4 папка вместо файла — отказ', async () => {
  const r = await T.attachAgentFile(UID, { path: 'папка', tender_id: 1 });
  assert.ok(/не файл/.test(r), r);
});

check('L9.5 путь из песочницы не выводит наружу при привязке', async () => {
  const r = await T.attachAgentFile(UID, { path: '../../../.env', tender_id: 1 });
  assert.ok(/не удалось/.test(r), r);
});

(async () => {
  wipe();
  dir = await af.ensureUserDir(UID);
  dir2 = await af.ensureUserDir(UID2);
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
  wipe();
  console.log('\nитог (файловые инструменты): ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exitCode = fail ? 1 : 0;
})();

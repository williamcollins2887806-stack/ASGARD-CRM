'use strict';
/**
 * Этап 0л: песочница файлов агента. Защита пути — главное, что здесь можно
 * сломать. Тест бьёт по каждой дыре, которой обычно пользуются.
 *
 * Если хоть один тест «выход запрещён» станет PASS с доступом — это уязвимость
 * (чтение .env, ключей, чужой папки), а не косметический баг.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const af = require('../src/services/agent-files');

const CASES = [];
const check = (name, fn) => CASES.push({ name, fn });

const UID = '900001';
const OTHER = '900002';
const base = path.join(af.AGENT_ROOT, UID);
const baseOther = path.join(af.AGENT_ROOT, OTHER);

/** Почистить песочницы теста. */
function wipe() {
  for (const d of [base, baseOther]) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
  }
}

check('S1 обычный относительный путь разрешён', async () => {
  await af.ensureUserDir(UID);
  const r = await af.safePath(UID, 'отчёт.xlsx');
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(r.abs.startsWith(base), 'путь вне базы: ' + r.abs);
  assert.strictEqual(path.dirname(r.abs), base);
});

check('S2 вложенная папка разрешена', async () => {
  const r = await af.safePath(UID, 'тендеры/2026/отчёт.md');
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(r.abs.startsWith(base));
});

check('S3 «..» в середине не выводит за корень', async () => {
  // `a/../../x` схлопывается в `../x` — это выход, отказ.
  const r = await af.safePath(UID, 'a/../../x.txt');
  assert.strictEqual(r.ok, false, 'выход через .. разрешён — УЯЗВИМОСТЬ');
  assert.ok(/вне рабочей папки/.test(r.error), r.error);
});

check('S4 «../» в начале — отказ', async () => {
  for (const p of ['../secret.txt', '../../etc/passwd', '..\\..\\win.ini']) {
    const r = await af.safePath(UID, p);
    assert.strictEqual(r.ok, false, 'путь «' + p + '» прошёл — УЯЗВИМОСТЬ');
  }
});

check('S5 абсолютный путь — отказ', async () => {
  for (const p of ['/etc/passwd', '/var/www/asgard-crm/.env', 'C:/Windows/win.ini',
    'C:\\temp\\x.txt']) {
    const r = await af.safePath(UID, p);
    assert.strictEqual(r.ok, false, 'абсолютный «' + p + '» прошёл — УЯЗВИМОСТЬ');
  }
});

check('S6 .env и ключи запрещены', async () => {
  const bad = ['.env', '.env.local', '.env.production', 'id_rsa', '.npmrc',
    'ключ.key', 'cert.pem', 'store.p12', '.netrc'];
  for (const p of bad) {
    const r = await af.safePath(UID, p);
    assert.strictEqual(r.ok, false, 'секрет «' + p + '» разрешён — УЯЗВИМОСТЬ');
  }
});

check('S7 скрытые папки запрещены (кроме .trash)', async () => {
  const r = await af.safePath(UID, '.git/config');
  assert.strictEqual(r.ok, false, '.git/ прошёл — УЯЗВИМОСТЬ');
  const trash = await af.safePath(UID, '.trash/старый.txt');
  assert.strictEqual(trash.ok, true, '.trash должен быть доступен для корзины');
});

check('S8 чужой пользователь не достаёт файлы первого', async () => {
  await af.ensureUserDir(UID);
  await af.ensureUserDir(OTHER);
  fs.writeFileSync(path.join(base, 'секрет.txt'), 'данные первого');

  // Прямой путь к чужой папке — виден только как «выше корня».
  const r = await af.safePath(OTHER, '../' + UID + '/секрет.txt');
  assert.strictEqual(r.ok, false, 'доступ к чужой папке — УЯЗВИМОСТЬ');
});

check('S9 симлинк наружу блокируется', async () => {
  await af.ensureUserDir(UID);
  const linkPath = path.join(base, 'ссылка-наружу');
  try {
    fs.symlinkSync('/etc/passwd', linkPath);
  } catch (_) {
    // Windows без прав на симлинки — проверку пропускаем честно.
    return;
  }
  const r = await af.safePath(UID, 'ссылка-наружу');
  assert.strictEqual(r.ok, false, 'симлинк на /etc/passwd прошёл — УЯЗВИМОСТЬ');
});

check('S10 нулевой байт в пути — отказ', async () => {
  const r = await af.safePath(UID, 'отчёт.txt\u0000.exe');
  assert.strictEqual(r.ok, false, 'нулевой байт прошёл — УЯЗВИМОСТЬ');
});

check('S11 пустой путь без allowRoot — отказ', async () => {
  const r = await af.safePath(UID, '');
  assert.strictEqual(r.ok, false, 'пустой путь прошёл как файл');
  const root = await af.safePath(UID, '', { allowRoot: true });
  assert.strictEqual(root.ok, true, 'корень должен открываться с allowRoot');
});

check('S12 mustExist на несуществующем — отказ', async () => {
  const r = await af.safePath(UID, 'нет-такого.txt', { mustExist: true });
  assert.strictEqual(r.ok, false, r.error);
  assert.ok(/не найден/.test(r.error), r.error);
});

check('S13 кириллица и пробелы в именах работают', async () => {
  const r = await af.safePath(UID, 'папка с пробелом/Отчёт за ноябрь 2026.xlsx');
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(r.abs.indexOf('Отчёт за ноябрь') > 0);
});

check('S14 спецсимволы в имени допустимы, но не ломают путь', async () => {
  const r = await af.safePath(UID, 'a&b(c)[1]#2.txt');
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(r.abs.startsWith(base));
});

check('S15 лимит размера файла работает', () => {
  const ok = af.checkSize(1024);
  assert.strictEqual(ok.ok, true);
  const too = af.checkSize(af.MAX_FILE_BYTES + 1);
  assert.strictEqual(too.ok, false, 'файл сверх лимита прошёл');
  assert.ok(/больше лимита/.test(too.error));
});

check('S16 подсчёт файлов не считает корзину', async () => {
  // Путь берём ЧЕРЕЗ сервис, а не собираем руками: `ensureUserDir`
  // нормализует uid, и самодельный `path.join(ROOT, uid)` может разойтись
  // с тем, что реально используется (именно это дало ложный FAIL).
  // Папку чистим: предыдущие тесты оставляют в ней файлы, и тогда «2» — не
  // дефект подсчёта, а чужой мусор от S1..S15.
  const dir = await af.ensureUserDir(UID);
  fs.rmSync(dir, { recursive: true, force: true });
  await af.ensureUserDir(UID);
  fs.mkdirSync(path.join(dir, '.trash'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.trash', 'удалённый.txt'), 'x');
  fs.writeFileSync(path.join(dir, 'живой.txt'), 'x');
  const n = await af.countFiles(dir, 10);
  assert.strictEqual(n, 1, 'корзина попала в подсчёт: ' + n);
});

check('S17 разрешённые расширения для создания', () => {
  for (const e of ['.txt', '.csv', '.md', '.json', '.xlsx', '.docx', '.pdf']) {
    assert.strictEqual(af.isWritableExt('файл' + e), true, e + ' не разрешён');
  }
  for (const e of ['.exe', '.sh', '.bat', '.dll', '.so']) {
    assert.strictEqual(af.isWritableExt('файл' + e), false, e + ' разрешён — опасно');
  }
});

check('S18 корень песочницы внутри проекта, а не в /tmp', () => {
  assert.ok(af.AGENT_ROOT.indexOf('agent_files') >= 0, 'корень не тот: ' + af.AGENT_ROOT);
  assert.ok(path.isAbsolute(af.AGENT_ROOT), 'корень не абсолютный');
});

check('S19 uid без цифр — отказ', async () => {
  for (const bad of ['', null, undefined, 'abc', '../12']) {
    const r = await af.safePath(bad, 'x.txt');
    assert.strictEqual(r.ok, false, 'uid «' + String(bad) + '» принят — УЯЗВИМОСТЬ');
  }
});

check('S20 разные uid — разные папки', async () => {
  const a = await af.safePath('900001', 'f.txt');
  const b = await af.safePath('900002', 'f.txt');
  assert.strictEqual(a.ok, true); assert.strictEqual(b.ok, true);
  assert.notStrictEqual(path.dirname(a.abs), path.dirname(b.abs));
  assert.ok(a.abs.indexOf('900001') > 0 && b.abs.indexOf('900002') > 0);
  assert.ok(a.abs.indexOf('900002') < 0, 'uid 900001 попал в папку 900002');
});

(async () => {
  wipe();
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
  console.log('\nитог (песочница): ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exitCode = fail ? 1 : 0;
})();

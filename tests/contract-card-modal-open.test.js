'use strict';

/**
 * tests/contract-card-modal-open.test.js
 *
 * Гейт на два дефекта 25.11.2026.
 *
 * 1) «Нажимаю на карточку договора — ничего не происходит».
 *    HTML карточки: <div id="contractCardModal"><div class="cm-overlay">...
 *    Стили .cm-overlay/.cm-card были объявлены ТОЛЬКО для #contractModal,
 *    #contractSelectorModal и #newCustomerModal. Для #contractCardModal их не
 *    было, поэтому overlay не получал position:fixed, карточка не всплывала
 *    поверх страницы и уезжала пустым блоком вниз — визуально «клик мёртв».
 *
 * 2) Скан договора.
 *    Ссылка вела прямо на /uploads/mail/.../Договор _ 16 2026 ...г..pdf.
 *    @fastify/static отдаёт 403, если в пути есть `..` (защита от обхода),
 *    поэтому файл не открывался. Плюс bindCardActions был заглушкой —
 *    кнопки внутри карточки не были подписаны на события.
 *
 * Проверки детерминированные: читаем исходники, ничего не запускаем.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FRONT = path.join(ROOT, 'public', 'assets', 'js', 'contracts.js');
const ROUTE = path.join(ROOT, 'src', 'routes', 'contracts.js');
const LIGHT = path.join(ROOT, 'public', 'assets', 'css', 'light-theme.css');
const IMAP = path.join(ROOT, 'src', 'services', 'imap.js');
const SORTER = path.join(ROOT, 'src', 'services', 'email-folder-sorter.js');

const front = fs.readFileSync(FRONT, 'utf8');
const route = fs.readFileSync(ROUTE, 'utf8');
const light = fs.readFileSync(LIGHT, 'utf8');
const imap = fs.readFileSync(IMAP, 'utf8');
const sorter = fs.readFileSync(SORTER, 'utf8');

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, pass: true });
    console.log(`PASS  ${name}`);
  } catch (e) {
    results.push({ name, pass: false, proof: e.message });
    console.log(`FAIL  ${name}\n      ${e.message}`);
  }
}

// ── 1. Карточка договора реально всплывает ────────────────────────────────

check('в разметке карточки есть контейнер #contractCardModal', () => {
  assert.ok(/id="contractCardModal"/.test(front),
    'не найден <div id="contractCardModal"> в public/assets/js/contracts.js');
});

check('#contractCardModal .cm-overlay получает position:fixed', () => {
  const re = /#contractCardModal\s+\.cm-overlay\s*\{[^}]*position\s*:\s*fixed/;
  assert.ok(re.test(front),
    'нет правила `#contractCardModal .cm-overlay { position: fixed }` — '
    + 'карточка уедет пустым блоком вниз страницы, как в дефекте 25.11.2026');
});

check('#contractCardModal .cm-overlay имеет z-index выше страницы', () => {
  const block = front.match(/#contractCardModal\s+\.cm-overlay\s*\{[^}]*\}/);
  assert.ok(block, 'правило для #contractCardModal .cm-overlay не найдено');
  const z = block[0].match(/z-index\s*:\s*(\d+)/);
  assert.ok(z, 'в правиле #contractCardModal .cm-overlay нет z-index');
  assert.ok(Number(z[1]) >= 1000, 'z-index карточки должен быть >= 1000, получено ' + z[1]);
});

check('#contractCardModal .cm-card оформлен (фон/рамка/скругление)', () => {
  const block = front.match(/#contractCardModal\s+\.cm-card\s*\{[^}]*\}/);
  assert.ok(block, 'правило для #contractCardModal .cm-card не найдено');
  assert.ok(/background\s*:/.test(block[0]), 'у карточки нет background');
  assert.ok(/border-radius\s*:/.test(block[0]), 'у карточки нет border-radius');
});

check('светлая тема включает #contractCardModal .cm-card', () => {
  assert.ok(/html\[data-theme="light"\][^{]*#contractCardModal\s+\.cm-card/.test(light),
    'в light-theme.css нет ветки для #contractCardModal .cm-card — '
    + 'в светлой теме карточка останется тёмной');
});

// ── 2. Скан договора открывается ──────────────────────────────────────────

check('bindCardActions не заглушка', () => {
  assert.ok(!/function bindCardActions\(root, card\)\s*\{\s*void root;\s*void card;\s*\}/.test(front),
    'bindCardActions осталась пустой заглушкой — кнопки внутри карточки не реагируют на клик');
  assert.ok(/function bindCardActions\(root, card\)\s*\{[\s\S]{80,}/.test(front),
    'тело bindCardActions пустое');
});

check('ссылка на скан идёт через ACL-роут, а не напрямую в /uploads/', () => {
  assert.ok(/data-scan-href="\/api\/contracts\//.test(front),
    'кнопка скана не указывает на /api/contracts/:id/file');
  // Прямая ссылка на uploads работала бы только при отсутствии `..` в имени,
  // а @fastify/static отдаёт на такие пути 403.
  assert.ok(!/href="\$\{esc\(c\.file_url \|\| c\.file_path\)\}"/.test(front),
    'осталась прямая ссылка href на c.file_url/c.file_path — на файлах с `..` в имени это 403');
});

check('бэкенд отдаёт скан роутом GET /:id/file с проверкой роли', () => {
  assert.ok(/fastify\.get\('\/:id\/file'/.test(route),
    'в src/routes/contracts.js нет роута GET /:id/file');
  const m = route.match(/fastify\.get\('\/:id\/file'[\s\S]{0,300}?requireRoles\(CONTRACT_ROLES\)/);
  assert.ok(m, 'роут /:id/file не защищён requireRoles(CONTRACT_ROLES)');
});

check('роут скана отсекает выход за пределы uploads/', () => {
  assert.ok(/path\.relative\(uploadBase,\s*abs\)/.test(route),
    'нет проверки path.relative(uploadBase, abs) — возможен выход за каталог uploads');
  assert.ok(/relBack\.startsWith\('\.\.'\)/.test(route),
    'нет отсечения путей, ведущих наружу (`..`)');
});

check('роут скана отдаёт Content-Type по реальному расширению', () => {
  assert.ok(/safeContentType\(ext\)/.test(route),
    'не используется safeContentType — файл может уйти как text/html (класс D-220)');
});

// ── 3. Права рук ТО (запрос заказчика 25.11.2026) ─────────────────────────

check('TO может создавать и править договоры (бэкенд)', () => {
  const block = route.match(/const CONTRACT_WRITE_ROLES\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(block, 'не найден CONTRACT_WRITE_ROLES');
  assert.ok(/'TO'/.test(block[1]), 'в CONTRACT_WRITE_ROLES нет TO — РТО получит 403 на сохранение');
  assert.ok(/'HEAD_TO'/.test(block[1]), 'в CONTRACT_WRITE_ROLES нет HEAD_TO');
});

check('TO видит реестр договоров (бэкенд)', () => {
  const block = route.match(/const CONTRACT_ROLES\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(block, 'не найден CONTRACT_ROLES');
  assert.ok(/'TO'/.test(block[1]), 'в CONTRACT_ROLES нет TO');
  assert.ok(/'HEAD_TO'/.test(block[1]), 'в CONTRACT_ROLES нет HEAD_TO');
});

check('TO видит страницу /contracts (роутер фронта)', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'js', 'app.js'), 'utf8');
  const nav = app.match(/\{r:"\/contracts",[^}]*\}/);
  assert.ok(nav, 'в NAV app.js нет пункта /contracts');
  assert.ok(/roles:\[[^\]]*"TO"/.test(nav[0]), 'в NAV /contracts нет роли TO');
  const r = app.match(/AsgardRouter\.add\("\/contracts"[^;]*;/);
  assert.ok(r, 'нет регистрации роутера /contracts');
  assert.ok(/roles:\[[^\]]*"TO"/.test(r[0]), 'роутер /contracts не пускает TO — редирект «Недостаточно прав»');
});

// ── 4. Услуга договора и предпросмотр скана (V517, 25.11.2026) ────────────

check('справочник услуг содержит АВО, чистку, мойку, сварку и «Иное»', () => {
  const block = front.match(/const CONTRACT_SERVICES\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(block, 'в contracts.js нет CONTRACT_SERVICES');
  for (const id of ['avo', 'cleaning', 'washing', 'welding', 'other']) {
    assert.ok(new RegExp(`id:\\s*'${id}'`).test(block[1]),
      `в справочнике услуг нет '${id}'`);
  }
  const count = (block[1].match(/\{\s*id:/g) || []).length;
  assert.ok(count >= 20, 'услуг должно быть ≥20 (заказчик просил 20-30), найдено ' + count);
});

check('фильтр по услуге есть в реестре и уходит на сервер', () => {
  assert.ok(/id:\s*'fltService'/.test(front), 'нет фильтра fltService');
  assert.ok(/filters\.service/.test(front) && /q\.set\('service'/.test(front),
    'loadRegistry не передаёт service на сервер — фильтр «все на АВО» не сработает');
});

check('бэкенд фильтрует список по service', () => {
  assert.ok(/req\.query\.service/.test(route), 'роут не читает ?service=');
  assert.ok(/conds\.push\(`service = \$/.test(route), 'нет условия service = $N в SQL');
});

check('предпросмотр скана встроен в карточку', () => {
  assert.ok(/id="ccScanBox"/.test(front), 'нет блока предпросмотра ccScanBox');
  assert.ok(/cc-scan-frame/.test(front) && /cc-scan-img/.test(front),
    'нет ни iframe (PDF), ни img (картинки) для предпросмотра');
});

check('карточка показывает кто и когда создал', () => {
  assert.ok(/Информация о записи/.test(front), 'нет блока «Информация о записи»');
  assert.ok(/created_by_name/.test(front), 'не выводится имя автора');
  assert.ok(/formatDateTime/.test(front), 'нет форматирования даты-времени');
  assert.ok(/created_by_name/.test(route), 'бэкенд не отдаёт created_by_name');
});

check('миграция V517 объявляет service и индекс', () => {
  const mig = path.join(ROOT, 'migrations', 'V517__contract_service.sql');
  assert.ok(fs.existsSync(mig), 'нет миграции V517');
  const sql = fs.readFileSync(mig, 'utf8');
  assert.ok(/ADD COLUMN IF NOT EXISTS service\b/.test(sql), 'нет колонки service');
  assert.ok(/ADD COLUMN IF NOT EXISTS service_custom/.test(sql), 'нет колонки service_custom');
  assert.ok(/CREATE INDEX IF NOT EXISTS idx_contracts_service/.test(sql), 'нет индекса по услуге');
});

// ── 4. IMAP не роняет процесс (502 на всём API) ───────────────────────────

check('у каждого new ImapFlow есть обработчик error', () => {
  for (const [label, src] of [['imap.js', imap], ['email-folder-sorter.js', sorter]]) {
    const parts = src.split(/new\s+ImapFlow\s*\(/).slice(1);
    assert.ok(parts.length > 0, label + ': не найдено new ImapFlow');
    parts.forEach((chunk, i) => {
      // Слушатель должен стоять максимум через ~45 строк после создания клиента.
      const window = chunk.split('\n').slice(0, 45).join('\n');
      assert.ok(/\.on\(\s*'error'/.test(window),
        `${label}: клиент #${i + 1} создан без .on('error') — socket-timeout imapflow `
        + 'станет uncaughtException и уложит весь сервис (502 на всех /api/*)');
    });
  }
});

// ── Итог ─────────────────────────────────────────────────────────────────

const failed = results.filter((r) => !r.pass);
console.log(`\nИТОГ: ${results.length - failed.length}/${results.length} проверок пройдено`);
if (failed.length) {
  console.log('ПРОВАЛЫ:');
  failed.forEach((f) => console.log('  - ' + f.name + ': ' + f.proof));
  process.exit(1);
}

/**
 * F-4 / FAIL-4 (18.11.2026): карточки документов в чате Мимира и чтение
 * сканов через `read_file mode=pages`.
 *
 * ── Зачем постоянный тест, а не одноразовый прогон ───────────────────────
 * Карточка живёт в markdown-рендере и в разборе JSON — двух местах, где
 * ошибка не падает, а просто «ничего не появляется». Именно так F-4 и
 * прожил незамеченным: инструменты возвращали адрес PDF, а чат рисовал
 * текст. Проверяем числом: ссылки, распознавание трёх видов документа,
 * снятие сырого JSON, подсказку из события `tool` и ветку изображений.
 *
 * Запуск: node tests/mimir-chat-cards.test.js
 * Оболочка не нужна: файл чата — IIFE и наружу отдаёт только open/close,
 * поэтому хвост модуля подменяется на экспорт проверяемых функций.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');

// ── Заглушки окружения ──────────────────────────────────────────────────
// Бэкенд-часть требует сервисы, которые на загрузке читают конфиг БД и падают
// без `DB_PASSWORD`. Живая база тесту не нужна: `resolveDocFile` подменяется
// поддельным `db.query`, поэтому пароль — фиктивный.
if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'test-not-used';
if (!process.env.DB_USER) process.env.DB_USER = 'asgard';

const ROOT = path.join(__dirname, '..');
let pass = 0;
let fail = 0;

function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (extra != null ? ' :: ' + extra : '')); }
}

// ═══════════════════════════════════════════════════════════════════════════
// ЧАСТЬ 1. ФРОНТ: ссылки и карточки документов
// ═══════════════════════════════════════════════════════════════════════════

function loadChatModule() {
  const file = path.join(ROOT, 'public', 'assets', 'js', 'mimir_chat_app.js');
  const src = fs.readFileSync(file, 'utf8');
  const marker = 'window.AsgardMimirChat = { open: open, close: close };';
  if (src.indexOf(marker) < 0) throw new Error('маркер экспорта не найден — файл чата изменился');
  const patched = src.replace(marker,
    'globalThis.__mimirTestExports = { esc: esc, mdToHtml: mdToHtml, '
    + 'artifactsFromText: artifactsFromText, artifactFromJson: artifactFromJson, '
    + 'stripArtifactJson: stripArtifactJson, renderArtifactCard: renderArtifactCard, '
    + 'S: S };');
  const sandbox = {
    window: {},
    // На загрузке модуль только объявляет функции: DOM нужен внутри них.
    document: { addEventListener() {}, getElementById: () => null },
    localStorage: { getItem: () => '', setItem() {} },
    navigator: {}, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }),
    requestAnimationFrame: () => 0,
    console
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(patched, sandbox);
  return sandbox.__mimirTestExports;
}

function testFrontend() {
  console.log('\n── markdown-ссылки ──');
  const M = loadChatModule();

  const md = M.mdToHtml('Готово: [Открыть ТКП](/api/tkp/12/pdf) — проверьте.');
  check('markdown-ссылка → <a class="mca-link"',
    /<a class="mca-link" href="\/api\/tkp\/12\/pdf"/.test(md), md);
  check('текст ссылки сохранён', /Открыть ТКП<\/a>/.test(md), md);

  const bare = M.mdToHtml('Смотри https://example.com/tkp/1 и всё.');
  check('голый https → <a>',
    /<a class="mca-link" href="https:\/\/example\.com\/tkp\/1"/.test(bare), bare);

  const api = M.mdToHtml('Файл: /api/letter/9/render/pdf.');
  check('внутренний /api/... → <a>',
    /<a class="mca-link" href="\/api\/letter\/9\/render\/pdf"/.test(api), api);
  check('точка не попала в href', !/render\/pdf\."/.test(api), api);

  const xss = M.mdToHtml('[клик](javascript:alert(1))');
  check('javascript: не стал ссылкой', xss.indexOf('href') < 0, xss);

  console.log('\n── карточки документов ──');
  const previewJson = JSON.stringify({
    preview: true, url: '/api/tkp/preview-pdf', body: { subject: 'ТКП' },
    summary: 'ТКП по тендеру #5 · позиций 3 · без НДС 100 000 ₽'
  });
  const pv = M.artifactsFromText(previewJson);
  check('preview_tkp: одна карточка', pv.length === 1 && pv[0].art.kind === 'preview_tkp');
  check('preview_tkp: заголовок из постановки',
    pv.length === 1 && pv[0].art.title === 'ТКП готов к предпросмотру');
  check('preview_tkp: POST-режим и тело', pv.length === 1
    && pv[0].art.post === true && !!pv[0].art.body);
  check('preview_tkp: адрес — POST-эндпоинт',
    pv.length === 1 && pv[0].art.url === '/api/tkp/preview-pdf');

  const tkp = M.artifactsFromText('Готово.\n'
    + JSON.stringify({ ok: true, tkp_id: 1234, total_sum: 150000, final_sum: 183000 }));
  check('make_tkp: карточка из текста вокруг JSON',
    tkp.length === 1 && tkp[0].art.kind === 'make_tkp');
  check('make_tkp: заголовок «ТКП создан»',
    tkp.length === 1 && tkp[0].art.title === 'ТКП создан');
  check('make_tkp: GET-адрес по id',
    tkp.length === 1 && tkp[0].art.url === '/api/tkp/1234/pdf');
  check('make_tkp: номер и обе суммы', tkp.length === 1
    && tkp[0].art.rows[0][1] === '#1234'
    && /150 000/.test(tkp[0].art.rows[1][1])
    && /183 000/.test(tkp[0].art.rows[2][1]), JSON.stringify(tkp[0] && tkp[0].art.rows));

  const letter = M.artifactsFromText(JSON.stringify({
    ok: true, letter_id: 77, number: 'АС-2026-11-12', to_email: 'zak@example.ru',
    preview_url: '/api/letter/77/render/pdf', message: 'Письмо готово'
  }));
  check('send_letter: карточка', letter.length === 1 && letter[0].art.kind === 'send_letter');
  check('send_letter: номер АС-…',
    letter.length === 1 && /^АС-\d{4}-\d{2}-\d{2}$/.test(letter[0].art.rows[0][1]));
  check('send_letter: адрес PDF',
    letter.length === 1 && letter[0].art.url === '/api/letter/77/render/pdf');

  check('обычный текст → нет карточки',
    M.artifactsFromText('ТКП создан, сумма 100 ₽').length === 0);
  check('битый JSON → нет карточки',
    M.artifactsFromText('{ preview: true, url: }').length === 0);

  console.log('\n── несколько документов в одном ответе ──');
  const two = 'A ' + JSON.stringify({ preview: true, url: '/x', body: {} })
    + ' B ' + JSON.stringify({ ok: true, tkp_id: 7, total_sum: 1, message: 'ТКП создан' }) + ' C';
  const twoList = M.artifactsFromText(two);
  check('два JSON → две карточки', twoList.length === 2, String(twoList.length));
  const twoLeft = M.stripArtifactJson(two, twoList).replace(/\s+/g, ' ').trim();
  check('оба JSON сняты из текста, текст между ними цел', twoLeft === 'A B C', JSON.stringify(twoLeft));

  console.log('\n── снятие сырого JSON ──');
  const noisyText = 'Смета {черновик} готова.\n' + previewJson;
  const noisy = M.stripArtifactJson(noisyText, M.artifactsFromText(noisyText));
  check('скобка в обычном тексте не мешает снятию',
    noisy === 'Смета {черновик} готова.', JSON.stringify(noisy));
  check('без карточек текст не трогаем',
    M.stripArtifactJson('Просто ответ', null) === 'Просто ответ');

  console.log('\n── подсказка из события tool ──');
  const noSums = JSON.stringify({ ok: true, tkp_id: 987, message: 'ТКП создан' });
  check('без подсказки JSON без сумм не опознаётся',
    M.artifactsFromText(noSums).length === 0);
  const hinted = M.artifactsFromText(noSums, 'make_tkp');
  check('подсказка make_tkp → карточка', hinted.length === 1
    && hinted[0].art.kind === 'make_tkp');
  check('подсказка: номер и GET-адрес', hinted.length === 1
    && hinted[0].art.rows[0][1] === '#987'
    && hinted[0].art.url === '/api/tkp/987/pdf');
  check('подсказка не делает карточку из мусора',
    M.artifactsFromText('Просто текст без JSON', 'make_tkp').length === 0);

  console.log('\n── HTML карточки ──');
  const html = M.renderArtifactCard(tkp[0].art, '3:0');
  check('карточка: ключ для клика', /data-mca-art-open="3:0"/.test(html), html);
  check('карточка: кнопка «Открыть PDF»', /Открыть PDF/.test(html));
  check('карточка: заголовок и номер',
    /ТКП создан/.test(html) && /#1234/.test(html));
  check('карточка: адрес не в разметке (нужен Bearer)',
    html.indexOf('/api/tkp/1234/pdf') < 0, 'адрес утёк в HTML');
}

// ═══════════════════════════════════════════════════════════════════════════
// ЧАСТЬ 2. БЭКЕНД: ветка изображений в read_file
// ═══════════════════════════════════════════════════════════════════════════

/** Валидный PNG из «шахматки» — без внешних зависимостей. */
function makePng(size) {
  const table = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8 бит, RGB
  const raw = Buffer.alloc(size * (1 + size * 3));
  for (let y = 0; y < size; y++) {
    const off = y * (1 + size * 3);
    for (let x = 0; x < size; x++) {
      raw[off + 1 + x * 3] = (x * 7) & 0xff;
      raw[off + 2 + x * 3] = (y * 11) & 0xff;
      raw[off + 3 + x * 3] = 0x80;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))
  ]);
}

async function testBackend() {
  console.log('\n── read_file mode=pages: сканы ──');
  const tools = require('../src/services/mimir-agent-tools');
  const apiRoute = require('../src/routes/mimir_chat_api');

  const tmpDir = path.join(__dirname, '..', 'tmp', 'mimir-cards-test');
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  const pngPath = path.join(tmpDir, 'drawing.png');
  fs.writeFileSync(pngPath, makePng(40));
  const txtPath = path.join(tmpDir, 'note.txt');
  fs.writeFileSync(txtPath, 'обычный текст');
  const tifPath = path.join(tmpDir, 'scan.tif');
  fs.writeFileSync(tifPath, Buffer.from('II*\0', 'binary'));

  const dbFor = (abs, name, mime) => ({
    query: async (sql) => (/FROM documents/i.test(sql)
      ? { rows: [{ filename: abs, original_name: name, download_url: abs, file_url: abs, mime_type: mime }] }
      : { rows: [] })
  });
  const read = (db, name) => tools.executeTool(db, { id: 1, role: 'ADMIN' }, 'read_file',
    { tender_id: 1, name, mode: 'pages' });

  // PNG-скан: сразу картинкой, без конвертера.
  const pngRaw = await read(dbFor(pngPath, 'drawing.png', 'image/png'), 'drawing.png');
  let pngJson = null;
  try { pngJson = JSON.parse(pngRaw); } catch (_) { pngJson = null; }
  check('PNG: JSON с pages', !!pngJson && pngJson.mode === 'pages'
    && Array.isArray(pngJson.pages) && pngJson.pages.length === 1, pngRaw.slice(0, 120));
  check('PNG: поля совместимы с extractPagesForVision',
    !!pngJson && !!pngJson.pages[0].base64 && pngJson.pages[0].mime === 'image/png');
  const vision = pngJson ? apiRoute.extractPagesForVision('read_file', pngRaw, 15 * 1024 * 1024) : null;
  check('PNG: роут принимает ответ как страницу vision',
    !!vision && vision.pages.length === 1 && /data:image\/png/.test(vision.blocks[0].image_url.url),
    vision ? vision.caption : 'null');

  // Не картинка и не PDF — честный отказ, а не молчание.
  const txtRaw = await read(dbFor(txtPath, 'note.txt', 'text/plain'), 'note.txt');
  check('TXT: отказ с объяснением',
    /не PDF и не картинка/.test(txtRaw) && /mode=text/.test(txtRaw), txtRaw.slice(0, 120));

  // TIF: без конвертера — честно про конвертер (локально его нет).
  const tifRaw = await read(dbFor(tifPath, 'scan.tif', 'image/tiff'), 'scan.tif');
  check('TIF без конвертера: отказ про ImageMagick/sharp',
    /TIF не поддерживается/.test(tifRaw) && /ImageMagick/.test(tifRaw), tifRaw.slice(0, 160));

  // Файл без расширения, но с mime картинки: определяем по mime.
  const noExt = path.join(tmpDir, 'scan.bin');
  fs.copyFileSync(pngPath, noExt);
  const binRaw = await read(dbFor(noExt, 'scan.bin', 'image/png'), 'scan.bin');
  let binJson = null;
  try { binJson = JSON.parse(binRaw); } catch (_) { binJson = null; }
  check('картинка без расширения опознана по mime',
    !!binJson && binJson.mode === 'pages', binRaw.slice(0, 120));

  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log('F-4 / FAIL-4: карточки документов и чтение сканов');
testFrontend();
testBackend()
  .then(() => {
    console.log('\nИТОГ: ' + pass + ' PASS, ' + fail + ' FAIL');
    process.exit(fail ? 1 : 0);
  })
  .catch((e) => {
    console.log('FAIL  бэкенд-часть упала: ' + e.message);
    console.log('\nИТОГ: ' + pass + ' PASS, ' + (fail + 1) + ' FAIL');
    process.exit(1);
  });

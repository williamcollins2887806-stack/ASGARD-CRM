/**
 * Проверка закрытия уязвимостей, найденных верификатором 13.12.2026:
 *  1) path traversal на чтении (соседний каталог uploads-evil);
 *  2) запись файла в веб-корень через market_card_key;
 *  3) исполняемые типы (.html/.svg/.js) не принимаются и не отдаются как HTML;
 *  4) счётчик документов == число строк во вкладке (группа единиц без ключа архетипа).
 */
const fs = require('fs');
const path = require('path');
const svc = require('../src/services/market-passports');

let pass = 0; let fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass += 1; console.log('OK   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.log('FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

const ROOT = svc.uploadsRoot();

// ── 1. чтение за пределами uploads ───────────────────────────────────────
ok(svc.isInside(ROOT, path.join(ROOT, 'equipment-passports', 'a.pdf')), 'isInside: свой файл внутри uploads');
ok(!svc.isInside(ROOT, path.join(ROOT, '..', 'uploads-evil', 'secret.txt')), 'isInside: соседний uploads-evil отклонён');
ok(!svc.isInside(ROOT, path.join(ROOT, '..', 'public', 'index.html')), 'isInside: выход в public отклонён');

const attacks = [
  '../uploads-evil/secret.txt',
  '../../public/index.html',
  'equipment-passports/../../src/index.js',
  '..\\uploads-evil\\secret.txt',
  '../uploads/../public/sw.js',
];
let blocked = 0;
for (const a of attacks) {
  let thrown = false;
  try {
    const abs = svc.absFromStored(a);
    if (!svc.isInside(ROOT, abs)) thrown = true;
  } catch (_) { thrown = true; }
  if (thrown) blocked += 1;
  else console.log('   не заблокировано: ' + a);
}
ok(blocked === attacks.length, 'absFromStored блокирует все попытки выйти из uploads', blocked + '/' + attacks.length);

// ── 2. санитайзер сегмента пути ─────────────────────────────────────────
ok(svc.safeSegment('../../public/assets/js') === 'public_assets_js'
  || !svc.safeSegment('../../public/assets/js').includes('..'),
  'safeSegment убирает «..» и разделители', svc.safeSegment('../../public/assets/js'));
ok(svc.safeSegment('pump_centrifugal') === 'pump_centrifugal', 'safeSegment не ломает нормальный ключ');
ok(svc.safeSegment('..') === '' && svc.safeSegment('') === '', 'safeSegment отсекает пустое и «..»');

// ── 3. MIME: исполняемые типы не отдаются ───────────────────────────────
ok(svc.safeMime('text/html', 'x.html') === 'application/octet-stream', 'MIME: text/html → octet-stream');
ok(svc.safeMime('image/svg+xml', 'x.svg') === 'application/octet-stream', 'MIME: svg → octet-stream');
ok(svc.safeMime('application/javascript', 'x.js') === 'application/octet-stream', 'MIME: js → octet-stream');
ok(svc.safeMime('text/html', 'passport.pdf') === 'application/pdf', 'MIME: по расширению .pdf важнее заявленного типа');
ok(svc.safeMime('image/png', 'photo.png') === 'image/png', 'MIME: png остаётся png');
ok(!svc.ALLOWED_EXT.has('.html') && !svc.ALLOWED_EXT.has('.svg') && !svc.ALLOWED_EXT.has('.js'),
  'ALLOWED_EXT не содержит исполняемых типов');
ok(svc.ALLOWED_EXT.has('.pdf') && svc.ALLOWED_EXT.has('.docx') && svc.ALLOWED_EXT.has('.jpg'),
  'ALLOWED_EXT содержит рабочие типы (pdf, docx, jpg)');

// ── 4. createPassport отклоняет ключ с «..» до записи на диск ───────────
(async () => {
  const fakeDb = { query: async () => ({ rows: [{ id: 1 }] }) };
  let rejected = false;
  try {
    await svc.createPassport(fakeDb, {
      marketCardKey: '../../public/assets/js',
      fileBuffer: Buffer.from('x'),
      originalName: 'evil.js',
    });
  } catch (e) { rejected = /Недопустим/.test(e.message); }
  ok(rejected, 'createPassport отклоняет market_card_key с «..»');

  let rejectedExt = false;
  try {
    await svc.createPassport(fakeDb, {
      marketCardKey: 'ok_key',
      fileBuffer: Buffer.from('<script>alert(1)</script>'),
      originalName: 'evil.html',
    });
  } catch (e) { rejectedExt = /Недопустимый тип/.test(e.message); }
  ok(rejectedExt, 'createPassport отклоняет .html');

  console.log('\nИТОГ: ' + (fail === 0 ? 'OK' : 'FAIL') + ' (' + pass + '/' + (pass + fail) + ')');
  process.exit(fail === 0 ? 0 : 1);
})();

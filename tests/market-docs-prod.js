/** Живая проверка на ПРОДЕ: паспорта (скачивание/предпросмотр), фильтр+название, вкладки карточек. */
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');

const BASE = process.env.PROD_BASE || 'https://crm.asgard-sz.ru';
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8')
  .split(/\r?\n/).find((l) => l.startsWith('JWT_SECRET=')) || '').slice('JWT_SECRET='.length).trim();

let pass = 0; let fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass += 1; console.log('OK   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.log('FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const token = jwt.sign({ id: 1, role: 'ADMIN', login: 'verify_bot', pinVerified: true }, SECRET, { expiresIn: '2h' });
  const H = { Authorization: 'Bearer ' + token };

  // 1. поиск: фильтр «с документами» + название одновременно
  const r1 = await fetch(BASE + '/api/warehouse/market/search?has_passports=yes&q=' + encodeURIComponent('насос') + '&limit=30', { headers: H });
  const j1 = await r1.json().catch(() => ({}));
  const items1 = j1.items || [];
  ok(r1.status === 200, 'поиск has_passports=yes + q=насос — status', String(r1.status));
  ok(items1.length > 0, 'поиск вернул позиции', 'найдено=' + items1.length);
  ok(items1.every((i) => Number(i.passport_count) > 0), 'все позиции реально с документами',
    'без документов=' + items1.filter((i) => !(Number(i.passport_count) > 0)).length);
  ok(items1.every((i) => /насос/i.test(String(i.title || ''))), 'все позиции по названию «насос»',
    'не совпало=' + items1.filter((i) => !/насос/i.test(String(i.title || ''))).length);

  // 2. has_passports=no
  const r2 = await fetch(BASE + '/api/warehouse/market/search?has_passports=no&limit=30', { headers: H });
  const j2 = await r2.json().catch(() => ({}));
  const items2 = j2.items || [];
  ok(r2.status === 200 && items2.length > 0, 'поиск has_passports=no', 'позиций=' + items2.length);
  ok(items2.every((i) => !(Number(i.passport_count) > 0)), 'в выдаче нет позиций с документами',
    'с документами=' + items2.filter((i) => Number(i.passport_count) > 0).length);

  // 3. без токена — 401
  const r3 = await fetch(BASE + '/api/warehouse/market/search?has_passports=yes');
  ok(r3.status === 401, 'поиск без токена закрыт', 'status=' + r3.status);

  // 4. документы конкретной карточки + скачивание/предпросмотр
  const probe = items1.find((i) => Number(i.passport_count) > 0) || items2[0];
  const qsParts = [];
  if (probe && probe.market_card_key) qsParts.push('market_card_key=' + encodeURIComponent(probe.market_card_key));
  if (probe) qsParts.push((probe.kind === 'equipment' ? 'equipment_id=' : 'product_id=') + probe.id);
  const qs = qsParts.join('&');
  let docs = [];
  if (qs) {
    const r4 = await fetch(BASE + '/api/warehouse/market/passports?' + qs, { headers: H });
    const j4 = await r4.json().catch(() => ({}));
    docs = j4.items || [];
    ok(r4.status === 200, 'список документов карточки — status', String(r4.status) + ', ' + qs);
    ok(docs.length > 0, 'документы у карточки есть', 'штук=' + docs.length);
  } else {
    ok(false, 'нашлась карточка для проверки документов');
  }

  if (docs.length) {
    const d = docs[0];
    const dl = d.download_url;
    const pv = d.preview_url;
    // без токена
    const r5 = await fetch(BASE + dl);
    ok(r5.status === 401, 'файл без токена закрыт', 'status=' + r5.status);
    // с токеном — скачивание
    const sep = dl.indexOf('?') >= 0 ? '&' : '?';
    const r6 = await fetch(BASE + dl + sep + 'token=' + encodeURIComponent(token));
    const buf = Buffer.from(await r6.arrayBuffer());
    ok(r6.status === 200 && buf.length > 0, 'скачивание по ?token= отдаёт файл',
      'status=' + r6.status + ', байт=' + buf.length + ', ' + (r6.headers.get('content-disposition') || ''));
    ok((r6.headers.get('content-disposition') || '').includes('attachment'), 'скачивание = attachment',
      r6.headers.get('content-disposition') || '-');
    // с токеном — предпросмотр inline
    const sep2 = pv.indexOf('?') >= 0 ? '&' : '?';
    const r7 = await fetch(BASE + pv + sep2 + 'token=' + encodeURIComponent(token));
    const buf2 = Buffer.from(await r7.arrayBuffer());
    ok(r7.status === 200 && buf2.length > 0, 'предпросмотр inline по ?token= отдаёт файл',
      'status=' + r7.status + ', байт=' + buf2.length);
    ok((r7.headers.get('content-disposition') || '').includes('inline'), 'предпросмотр = inline',
      r7.headers.get('content-disposition') || '-');
  }

  // 5. фронтовые файлы на проде
  const r8 = await fetch(BASE + '/assets/js/warehouse-passports.js');
  const t8 = await r8.text();
  ok(r8.status === 200 && /window\.Wh2Docs/.test(t8), 'warehouse-passports.js на проде',
    'status=' + r8.status + ', байт=' + t8.length);
  const r9 = await fetch(BASE + '/index.html');
  const t9 = await r9.text();
  ok(/warehouse-passports\.js/.test(t9), 'index.html подключает warehouse-passports.js',
    (t9.match(/warehouse-passports\.js\?v=([\d.]+)/) || [])[0] || '-');
  const r10 = await fetch(BASE + '/sw.js');
  const t10 = await r10.text();
  const sv = (t10.match(/SHELL_VERSION = '([\d.]+)'/) || [])[1];
  const localSw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  const expected = (localSw.match(/SHELL_VERSION = '([\d.]+)'/) || [])[1];
  ok(sv === expected, 'sw.js на проде — версия совпадает с локальной', sv + ' / ожидалась ' + expected);

  console.log('\nИТОГ: ' + (fail === 0 ? 'OK' : 'FAIL') + ' (' + pass + '/' + (pass + fail) + ')');
  process.exit(fail === 0 ? 0 : 1);
})();

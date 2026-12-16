/**
 * Живой прогон на запущенном приложении (:3100): реальный HTTP + JWT из .env.
 * Проверяем 4 жалобы пользователя на том же сервере, что открывает браузер.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

const BASE = process.env.VERIFY_BASE || 'http://127.0.0.1:3100';
const envText = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
const env = {};
for (const line of envText.split(/\r?\n/)) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2];
}
const token = jwt.sign({ id: 1, role: 'ADMIN', login: 'verify_bot', pinVerified: true }, env.JWT_SECRET, { expiresIn: '2h' });
const H = { Authorization: 'Bearer ' + token };

const results = [];
const push = (n, ok, ev) => results.push({ n, ok, ev });

async function get(url) {
  const r = await fetch(BASE + url, { headers: H });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: r.status, headers: r.headers, text, json };
}

(async () => {
  // 1. Фильтр «с документами» и «без документов»
  for (const mode of ['all', 'yes', 'no']) {
    const r = await get(`/api/warehouse/market/search?limit=30&has_passports=${mode}`);
    const items = (r.json && r.json.items) || [];
    const withDocs = items.filter((x) => Number(x.passport_count) > 0).length;
    const ok = r.status === 200 && items.length > 0 &&
      (mode === 'yes' ? withDocs === items.length : mode === 'no' ? withDocs === 0 : true);
    push(`/search has_passports=${mode}`, ok, `status=${r.status}, позиций=${items.length}, с документами=${withDocs}`);
  }

  // 2. Название + документы одновременно
  for (const term of ['насос', 'перчат', 'каска']) {
    const r = await get(`/api/warehouse/market/search?limit=30&has_passports=yes&q=${encodeURIComponent(term)}`);
    const items = (r.json && r.json.items) || [];
    const withDocs = items.filter((x) => Number(x.passport_count) > 0).length;
    push(`название «${term}» + документы`, r.status === 200 && items.length > 0 && withDocs === items.length,
      `позиций=${items.length}, с документами=${withDocs}`);
  }

  // 3. Список документов по карточке
  const search = await get('/api/warehouse/market/search?limit=1&has_passports=yes&kind=equipment');
  const first = ((search.json && search.json.items) || [])[0];
  if (first) {
    const qs = `equipment_id=${first.id}` + (first.market_card_key ? '&market_card_key=' + encodeURIComponent(first.market_card_key) : '');
    const r = await get('/api/warehouse/market/passports?' + qs);
    const docs = (r.json && r.json.items) || [];
    push('документы карточки отдаются', r.status === 200 && docs.length > 0, `status=${r.status}, документов=${docs.length}`);
    if (docs.length) {
      const d = docs[0];
      // без заголовка Authorization и без ?token= — должен быть 401
      const plain = await fetch(`${BASE}/api/warehouse/market/passports/${d.id}/file`);
      push('файл без токена закрыт', plain.status === 401, `status=${plain.status}`);
      // токен в query, как это делает браузер по ссылке
      const dl = await fetch(`${BASE}/api/warehouse/market/passports/${d.id}/file?token=${encodeURIComponent(token)}`);
      const buf = Buffer.from(await dl.arrayBuffer());
      const dlText = buf.toString('utf8');
      // Локально файлов паспортов нет (они на проде) — значит допустим и 404
      // «Файл отсутствует на диске». Важно, что это НЕ 401.
      const dlOk = dl.status === 200 ? buf.length > 0 : (dl.status === 404 && /Файл отсутствует/.test(dlText));
      push('скачивание по ?token= проходит авторизацию', dlOk,
        `status=${dl.status}, байт=${buf.length}, disposition=${dl.headers.get('content-disposition') || '-'}`);
      const pv = await fetch(`${BASE}/api/warehouse/market/passports/${d.id}/file?inline=1&token=${encodeURIComponent(token)}`);
      const buf2 = Buffer.from(await pv.arrayBuffer());
      const pvText = buf2.toString('utf8');
      const pvOk = pv.status === 200 ? buf2.length > 0 : (pv.status === 404 && /Файл отсутствует/.test(pvText));
      push('предпросмотр inline по ?token= проходит авторизацию', pvOk,
        `status=${pv.status}, байт=${buf2.length}, disposition=${pv.headers.get('content-disposition') || '-'}`);
    }
  } else {
    push('нашлась карточка с документами', false, 'выдача пуста');
  }

  // 4. Разная структура: у товара и единицы одинаковый набор полей
  const need = ['title', 'unit_hint', 'badge_label', 'passport_count', 'stock_qty'];
  const pRes = await get('/api/warehouse/market/search?limit=30&kind=product');
  const eRes = await get('/api/warehouse/market/search?limit=30&kind=equipment');
  const prod = (((pRes.json || {}).items) || [])[0];
  const eq = (((eRes.json || {}).items) || [])[0];
  const missP = prod ? need.filter((k) => !(k in prod)) : need;
  const missE = eq ? need.filter((k) => !(k in eq)) : need;
  push('набор полей карточки одинаков у товара и единицы', missP.length === 0 && missE.length === 0,
    `товар: не хватает [${missP.join(',')}]; единица: не хватает [${missE.join(',')}]`);

  let fail = 0;
  for (const r of results) { if (!r.ok) fail += 1; console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.n} — ${r.ev}`); }
  console.log(`\nИТОГ: ${fail ? 'FAIL ' + fail : 'OK'} (${results.length - fail}/${results.length})`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ОШИБКА:', e.message); process.exit(1); });

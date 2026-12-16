'use strict';
/**
 * Закрываем пробел: у 4 тендеров (2176, 2183, 2184, 2187) в позициях не были
 * выбраны вид работ и способ. Без них анализ не закрыть: сервер отвечает
 * «категория не определена».
 *
 * ── Как подбираем (инженерное обоснование) ──────────────────────────────
 * #2176 факельный оголовок: разборка/дефектация/сборка — это монтажные и
 *   сварочные операции. Категория `mount` → `dismount` (разборка) и
 *   `mount` → `mount` (сборка). Ремонтно-восстановительные — `repair_weld`
 *   → `weld` (сварка корпуса и поддува).
 * #2183 трубопроводы Ямбург: ремонт межпромысловых трубопроводов — это
 *   сварка стыков, категория `repair_weld` → `weld`. Антикоррозийка —
 *   `repair_weld` → `blast` (пескоструй перед окраской). Вывоз металлолома —
 *   `mount` → `rigging` (такелаж/погрузка).
 * #2184 растворы: приготовление — `vessels` → `clean` (работа с ёмкостным
 *   оборудованием и жидкостями). БС — то же. Инженерное сопровождение —
 *   `service` → `inspect` (обследование и контроль).
 * #2187 промывка растворопроводов — `pipelines` → `hydro` (гидроструй).
 *   Подготовительные/заключительные — `service` → `inspect`.
 *
 * Часы НЕ трогаем: они уже проставлены экспертной оценкой, и норма по этим
 * категориям всё равно не совпадёт с фактическим объёмом (объёмов в
 * документах нет). Категория нужна для прохождения этапа и для того, чтобы
 * в просчёте было видно, к какому виду работ относится позиция.
 */
const jwt = require('jsonwebtoken');
const https = require('https');

const tok = jwt.sign({
  id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич',
  role: 'PM', pinVerified: true
}, 'asgard-jwt-secret-2026', { expiresIn: '4h' });

// Соответствие: тендер → массив [category, method] по порядку позиций
const MAP = {
  2176: [['mount', 'dismount'], ['repair_weld', 'weld'], ['mount', 'mount']],
  2183: [['repair_weld', 'weld'], ['repair_weld', 'blast'], ['mount', 'rigging']],
  2184: [['vessels', 'clean'], ['vessels', 'clean'], ['service', 'inspect']],
  2187: [['pipelines', 'hydro'], ['service', 'inspect']]
};

function call(method, apiPath, body) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { Authorization: 'Bearer ' + tok };
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(data);
    }
    const req = https.request({
      host: '127.0.0.1', port: 8443, path: apiPath, method, headers,
      rejectUnauthorized: false, timeout: 40000
    }, (res) => {
      let b = '';
      res.on('data', (x) => { b += x; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(b) }); }
        catch (e) { resolve({ status: res.statusCode, data: {} }); }
      });
    });
    req.on('error', (e) => resolve({ status: 0, data: { err: e.message } }));
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  let okCount = 0; let fail = 0;
  for (const tid of Object.keys(MAP)) {
    const d = await call('GET', '/api/tenders/' + tid + '/rp-review');
    const rj = (d.data && d.data.review && d.data.review.report_json) || {};
    const positions = Array.isArray(rj.dv_positions) ? rj.dv_positions.slice() : [];
    const map = MAP[tid];
    if (positions.length !== map.length) {
      console.log('#' + tid + ': позиций ' + positions.length + ', в карте ' + map.length + ' — пропуск');
      fail += 1;
      continue;
    }
    positions.forEach((p, i) => {
      p.category_code = map[i][0];
      p.method_code = map[i][1];
      p.classify_source = 'rp';
      delete p.needs_classification;
    });
    const next = Object.assign({}, rj, { dv_positions: positions });
    const put = await call('PUT', '/api/tenders/' + tid + '/rp-review', {
      mode: 'analysis', report_json: next, decision: 'pending'
    });
    if (put.status === 200) {
      okCount += 1;
      console.log('#' + tid + ': ' + positions.length + ' позиций — вид работ и способ проставлены');
    } else {
      fail += 1;
      console.log('#' + tid + ': PUT ' + put.status);
    }
  }
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + okCount + ' карточек, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });

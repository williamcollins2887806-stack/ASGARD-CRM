'use strict';
/**
 * Заполнить объёмы 2167 из ТЗ: площади секций золошлакоотвала.
 *
 * Данные из ТЗ п.1.3 (дословно):
 *   I-я секция золошлакоотвала.  Размеры д/ш: 1000*590 = 59000 м2
 *   II-я секция золошлакоотвала. Размеры д/ш: 1000*780 = 78000 м2
 *   Береговая насосная 1486 м2
 *
 * 137 га — это ВСЯ территория ГТС, а не объём расчистки: считать по 137 га
 * нельзя, заказчик даёт площади ограждающей дамбы I и II секций.
 */
const APP = '/var/www/asgard-crm';
require(APP + '/node_modules/dotenv').config({ path: APP + '/.env' });
const fs = require('fs');
const { Client } = require(APP + '/node_modules/pg');

const T = Number(process.argv[2] || 2167);
const SAVE = process.argv.includes('--save');
const OUT = '/tmp/vol_' + T + '.txt';

// Площади из ТЗ. Только для «расчистки площадей»: кустарник/мелколесье и
// камыш — это одна и та же территория в разных состояниях, поэтому делим
// поровну между видами работ по каждому типу поросли.
const SECTION_M2 = 59000 + 78000; // I + II секции = 137 000 м2

(async () => {
  const db = new Client({ host: 'localhost', user: 'asgard', password: '123456789', database: 'asgard_crm' });
  await db.connect();
  const out = [];

  const sess = (await db.query(
    'SELECT stage_version, stage_state FROM tkp_quick_sessions WHERE tender_id=$1 ORDER BY stage_version DESC LIMIT 1',
    [T]
  )).rows[0];
  if (!sess) { out.push('нет сессии'); fs.writeFileSync(OUT, out.join('\n')); await db.end(); return; }

  const st = sess.stage_state || {};
  const ps = JSON.parse(JSON.stringify(Array.isArray(st.positions) ? st.positions : []));
  out.push('тендер ' + T + ' | версия ' + sess.stage_version + ' | позиций ' + ps.length);
  out.push('площадь секций из ТЗ: ' + SECTION_M2 + ' м2');

  // Группы работ, которым достаётся площадь.
  const cleaning = ps.filter((p) => /расчистка площадей/i.test(String(p.name || '')));
  const stumps = ps.filter((p) => /корчевание пней/i.test(String(p.name || '')));
  const haul = ps.filter((p) => /погрузка.*растительн|транспортировка/i.test(String(p.name || '')));
  out.push('расчисток: ' + cleaning.length + ' | корчеваний: ' + stumps.length + ' | вывоз: ' + haul.length);

  // Площадь делим между расчистками поровну: каждый вид поросли занимает
  // часть территории, точных долей в ТЗ нет. Это честнее, чем ставить 137 000
  // каждой строке (тогда сумма была бы в 5 раз больше площади объекта).
  if (cleaning.length) {
    const each = Math.round(SECTION_M2 / cleaning.length);
    cleaning.forEach((p) => {
      p.volume = each;
      p.unit = 'м2';
      p.volume_source = 'document';
      p.volume_proof = 'ТЗ п.1.3: I секция 1000*590 = 59000 м2, II секция 1000*780 = 78000 м2. '
        + 'Всего ' + SECTION_M2 + ' м2, разделено между ' + cleaning.length + ' видами расчистки.';
    });
    out.push('расчисткам проставлено по ' + each + ' м2');
  }

  // Пни: в Приложении №4 и ТЗ числа пней нет. Оставляем пусто и помечаем —
  // это реальный пробел данных, выдумывать нельзя.
  stumps.forEach((p) => {
    p.volume_source = 'needs_customer';
    p.note = 'Число пней в документах не указано — нужен запрос ТО';
  });
  out.push('корчеваний помечено «нужен запрос ТО»: ' + stumps.length);

  // Вывоз растительных отходов — в тоннах, зависит от массы поросли.
  // Массы в ТЗ нет: считаем справочно от площади нельзя, оставляем запрос.
  haul.forEach((p) => {
    p.volume_source = 'needs_customer';
    p.note = 'Масса растительных отходов в документах не указана — нужен запрос ТО';
  });

  out.push('');
  ps.slice(0, 12).forEach((p) => {
    out.push('  ' + String(p.name).slice(0, 44) + ' | ' + (p.volume || '—') + ' ' + (p.unit || ''));
  });

  if (SAVE) {
    const next = Object.assign({}, st, { positions: ps });
    await db.query(
      'UPDATE tkp_quick_sessions SET stage_state=$1::jsonb, updated_at=NOW() WHERE tender_id=$2 AND stage_version=$3',
      [JSON.stringify(next), T, sess.stage_version]
    );
    out.push('СОХРАНЕНО');
  }
  fs.writeFileSync(OUT, out.join('\n'));
  await db.end();
})().catch((e) => fs.writeFileSync(OUT, 'FATAL ' + e.message + '\n' + e.stack));

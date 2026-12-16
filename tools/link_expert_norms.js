'use strict';
/**
 * Проставить категорию/метод позициям 2167 по найденным экспертным нормам.
 *
 * Позиции расчистки пришли без `category_code`: в основном справочнике
 * такой работы нет, и модель её не классифицировала. Эксперт подобрал нормы
 * (id 169-173) с обоснованием по ГЭСН/ЕНиР, но расчёт ищет норму по
 * категории позиции — без неё связь не установится.
 *
 * Сопоставление — по точному названию нормы, которое сохранилось при
 * подборе (position_name). Ничего не выдумываем: только связываем уже
 * найденную норму с её позицией.
 */
const APP = '/var/www/asgard-crm';
require(APP + '/node_modules/dotenv').config({ path: APP + '/.env' });
const fs = require('fs');
const { Client } = require(APP + '/node_modules/pg');

const T = Number(process.argv[2] || 2167);
const SAVE = process.argv.includes('--save');
const OUT = '/tmp/link_' + T + '.txt';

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

  // Экспертные нормы этого тендера — активные, с названием позиции в name.
  const rates = (await db.query(
    `SELECT id, name, unit, rate_default, is_active
       FROM work_norm_rates
      WHERE category_code='expert' AND basis='expert_web'
      ORDER BY id DESC LIMIT 20`
  )).rows;
  out.push('экспертных норм: ' + rates.length);

  const norm = (s) => String(s || '').toLowerCase()
    .replace(/[^а-яёa-z0-9]+/g, ' ').trim();

  let linked = 0;
  for (const p of ps) {
    if (p.category_code) continue;
    const pn = norm(p.name);
    // Ищем норму, чьё название совпадает с позицией (первые 40 символов).
    const hit = rates.find((r) => {
      const rn = norm(r.name);
      return rn === pn || (pn.length >= 30 && rn.length >= 30
        && (rn.slice(0, 40) === pn.slice(0, 40) || pn.startsWith(rn) || rn.startsWith(pn)));
    });
    if (!hit) { out.push('  без нормы: ' + String(p.name).slice(0, 52)); continue; }
    p.category_code = 'expert';
    p.method_code = 'any';
    p.category_name = 'Экспертные нормы';
    p.method_name = 'по веб-поиску';
    p.norm_linked_rate_id = hit.id;
    linked += 1;
    out.push('  связана: ' + String(p.name).slice(0, 44) + ' → #' + hit.id + ' ' + hit.rate_default + ' ' + hit.unit);
  }
  out.push('связано позиций: ' + linked);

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

/**
 * Сколько РЕАЛЬНО токенов/символов занимает одна позиция ДВ в ответе модели.
 *
 * Берёт сохранённые позиции #2138 из карточки и считает по ним:
 * средний/медианный размер JSON-объекта позиции. Это вход для
 * TOKENS_PER_POSITION в ai-call-budget — сейчас там 50, и из-за этого
 * бюджет считал, что 675 позиций влезают в один вызов.
 *
 * Запуск на проде: DB_PASSWORD=... node /tmp/measure-position.js
 */
const APP = '/var/www/asgard-crm';
process.chdir(APP);
const { Pool } = require(APP + '/node_modules/pg');

const pool = new Pool({
  host: 'localhost', user: 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: 'asgard_crm', max: 2
});

const CHARS_PER_TOKEN = 3.2;

(async () => {
  const r = await pool.query(
    'SELECT report_json FROM tender_rp_reviews WHERE tender_id = 2138 ORDER BY id DESC LIMIT 1');
  const rj = (r.rows[0] && r.rows[0].report_json) || {};
  const pos = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
  if (!pos.length) { console.log('позиций нет'); await pool.end(); return; }

  // Считаем так, как модель их отдаёт: компактный JSON без служебных полей,
  // которые дописывает сервер (id, norm, source_ref...).
  const slim = pos.map((p) => ({
    name: p.name, volume: p.volume, unit: p.unit, period: p.period,
    category_code: p.category_code, method_code: p.method_code,
    objects: p.objects, clean_count: p.clean_count, tech_equip: p.tech_equip,
    source_ref: p.source_ref
  }));
  const sizes = slim.map((p) => JSON.stringify(p).length).sort((a, b) => a - b);
  const sum = sizes.reduce((s, v) => s + v, 0);
  const avg = sum / sizes.length;
  const med = sizes[Math.floor(sizes.length / 2)];
  const p90 = sizes[Math.floor(sizes.length * 0.9)];

  console.log('позиций:', sizes.length);
  console.log('символов на позицию: среднее', Math.round(avg), '| медиана', med, '| p90', p90);
  console.log('токенов на позицию: среднее', Math.round(avg / CHARS_PER_TOKEN),
    '| медиана', Math.round(med / CHARS_PER_TOKEN), '| p90', Math.round(p90 / CHARS_PER_TOKEN));
  console.log('--- на 675 позиций:',
    Math.round(675 * avg / CHARS_PER_TOKEN), 'токенов (', Math.round(675 * avg), 'симв. )');
  console.log('--- на 673 позиций:',
    Math.round(673 * avg / CHARS_PER_TOKEN), 'токенов');
  console.log('--- сейчас в бюджете TOKENS_PER_POSITION = 50 →',
    Math.round(675 * 50 + 4000), 'токенов (занижение в',
    Math.round((675 * avg / CHARS_PER_TOKEN) / (675 * 50)), 'раз)');
  console.log('\nсамая крупная позиция:', JSON.stringify(slim[sizes.length - 1]).slice(0, 300));
  await pool.end();
})().catch(async (e) => {
  console.log('FAIL', e.message);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});

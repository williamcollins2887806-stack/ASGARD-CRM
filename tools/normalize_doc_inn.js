'use strict';
/**
 * Нормализация ИНН в карточках после сведения дублей.
 *
 * После слияния поставщика документы ссылаются на рабочую карточку (supplier_id),
 * но в САМОМ документе остался старый ИНН, записанный при импорте. Из-за этого
 * связь «карточка ↔ договор» выглядит расходящейся, хотя контрагент один.
 *
 * Правим counterparty_inn ТОЛЬКО там, где supplier_id уже указывает на рабочего
 * поставщика и его ИНН валиден — то есть принадлежность подтверждена слиянием.
 *
 * Запуск: node /tmp/norminn.js [--apply]
 */
const { Client } = require('/var/www/asgard-crm/node_modules/pg');
const digits = (s) => String(s || '').replace(/\D/g, '');
const validInn = (v) => v.length === 10 || v.length === 12;
const APPLY = process.argv.includes('--apply');

(async () => {
  const db = new Client({ host: 'localhost', database: 'asgard_crm', user: 'asgard', password: '123456789' });
  await db.connect();

  const { rows } = await db.query(`
    SELECT d.id, d.counterparty_name, d.counterparty_inn, d.supplier_id,
           s.inn AS sup_inn, s.name AS sup_name, s.deleted_at
      FROM doc_registry d
      JOIN suppliers s ON s.id = d.supplier_id
     WHERE d.deleted_at IS NULL
       AND s.deleted_at IS NULL
       AND COALESCE(TRIM(s.inn),'') <> ''
     ORDER BY d.id`);

  const fix = [];
  /* 06.12.2026: нормализуем ИНН ТОЛЬКО для контрагентов, где слияние дублей
     уже подтверждено заказчиком или документом. Остальные расхождения
     (АэроОтель, Экопром, Агентство Лидер) могут быть РАЗНЫМИ юрлицами с
     похожим названием — их молча переписывать нельзя, это тот же класс ошибки,
     что привязка чужого договора. */
  const CONFIRMED = new Set([
    '7710489237', // Удачный Выбор — доказано сканами
    '7736289909', // Новый Ресурс — доказано сканом
    '3017052355', // Безопасность Труда — рабочий (46 заявок)
    '7743036465', // ППР — рабочий
    '5009062762', // Офисмаг — рабочий
  ]);
  const skipped = [];
  for (const r of rows) {
    const docInn = digits(r.counterparty_inn);
    const supInn = digits(r.sup_inn);
    if (!validInn(supInn)) continue;
    if (docInn === supInn) continue;
    if (!CONFIRMED.has(supInn)) { skipped.push({ ...r, docInn, supInn }); continue; }
    // Пустой ИНН в документе — тоже нормализуем (заполняем известным).
    fix.push({ ...r, docInn, supInn });
  }

  console.log(`карточек, где ИНН документа расходится с ИНН его поставщика: ${fix.length}`);
  const byPair = {};
  for (const f of fix) {
    const k = `${f.docInn || '(пусто)'} → ${f.supInn}  ${f.sup_name}`;
    byPair[k] = (byPair[k] || 0) + 1;
  }
  for (const [k, n] of Object.entries(byPair)) console.log(`  ${k}: ${n} карточек`);

  if (APPLY && fix.length) {
    for (const f of fix) {
      await db.query('UPDATE doc_registry SET counterparty_inn=$2, updated_at=NOW() WHERE id=$1', [f.id, f.supInn]);
    }
    console.log(`\nобновлено: ${fix.length}`);
  } else if (!APPLY) {
    if (skipped.length) {
      console.log(`\nНЕ трогаем (не подтверждено, могут быть разные юрлица): ${skipped.length}`);
      const seen = new Set();
      for (const x of skipped) {
        const k = `${x.docInn} → ${x.supInn} ${x.sup_name}`;
        if (!seen.has(k)) { seen.add(k); console.log('  ' + k); }
      }
    }
    console.log('\n(dry-run: добавьте --apply)');
  }

  await db.end();
})().catch(e => { console.log('ERR', e.stack); process.exit(1); });

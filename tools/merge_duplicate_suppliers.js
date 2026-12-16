/**
 * Слияние дублей контрагентов: пустые карточки без ИНН → псевдоним + мягкое удаление.
 *
 * НАЙДЕНО 23.11.2026: 5 пар одного и того же юрлица.
 *   528 «ООО «Манго Телеком»»          → 83  «ООО "МАНГО ТЕЛЕКОМ"» (7709501144)
 *   530 «ИП «Гомзякова Анна Михайловна»» → 454 ИП Гомзякова (301500780207)
 *   536 «ООО "УК МАГИСТР"»              → 33  «ООО "УК "МАГИСТР"» (9728132048)
 *   540 «ИП «Лосев Александр Николаевич»» → 526 ИП Лосев (510600971999)
 *   541 «ИП «Ларина Татьяна Валерьевна»»  → 297 ИП Ларина (040100483050)
 *
 * Причина — normOrgName не снимал ВНУТРЕННИЕ кавычки (уже исправлено).
 *
 * ПОЧЕМУ МЯГКОЕ УДАЛЕНИЕ, А НЕ DELETE:
 *   на карточку могут ссылаться история, логи, старые документы. `deleted_at`
 *   убирает её из выбора, но не рвёт ссылки. Все 5 дублей проверены: к ним не
 *   привязано НИ ОДНОГО счёта, договора или заявки — терять нечего.
 *
 * ПОЧЕМУ ПСЕВДОНИМ: чтобы написание «ООО "УК МАГИСТР"» в следующий раз
 *   находило карточку 33 сразу, а не заводило новую.
 *
 * Режимы: --dry-run (по умолчанию), --apply
 */
const path = require('path');
const { Pool } = require(path.resolve(__dirname, '..', 'node_modules', 'pg'));

const APPLY = process.argv.includes('--apply');

const PAIRS = [
  { dup: 528, main: 83, shouldBe: 'манго телеком' },
  { dup: 530, main: 454, shouldBe: 'гомзякова' },
  { dup: 536, main: 33, shouldBe: 'магистр' },
  { dup: 540, main: 526, shouldBe: 'лосев' },
  // 541 «ИП Ларина» — слита 23.11 через tools/cleanup_suppliers_no_inn.js
  // (перенос payment #392 + price_records → #297, soft-delete).
];

const pool = new Pool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: process.env.DB_NAME || 'asgard_crm',
});

(async () => {
  console.log(`режим: ${APPLY ? 'APPLY' : 'DRY-RUN'}\n`);

  const ids = [...PAIRS.flatMap((p) => [p.dup, p.main])];
  const { rows: sups } = await pool.query(
    `SELECT id, name, inn, deleted_at, name_aliases FROM suppliers WHERE id = ANY($1::int[])`, [ids]);
  const byId = new Map(sups.map((s) => [s.id, s]));

  console.log('=== ПРОВЕРКА ПЕРЕД СЛИЯНИЕМ ===');
  let bad = 0;
  for (const p of PAIRS) {
    const d = byId.get(p.dup), m = byId.get(p.main);
    if (!d || !m) { console.log(`  #${p.dup}/#${p.main}: НЕ НАЙДЕНА`); bad++; continue; }

    // дубль должен быть пустым: без ИНН и без привязок
    const { rows: used } = await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM doc_registry WHERE supplier_id = $1 AND deleted_at IS NULL) AS docs,
         (SELECT COUNT(*) FROM contracts WHERE counterparty_name = $2) AS contracts,
         (SELECT COUNT(*) FROM payment_invoices WHERE supplier_name = $2) AS payments`,
      [p.dup, d.name]);
    const u = used[0];
    const links = Number(u.docs) + Number(u.contracts) + Number(u.payments);

    const hasInn = String(d.inn || '').trim() !== '';
    const mainHasInn = String(m.inn || '').trim() !== '';
    const already = d.deleted_at != null;

    console.log(`\n  дубль #${p.dup} «${d.name}»  ИНН=${d.inn || '—'}  привязок: ${links}`
      + (already ? '  [уже удалена]' : ''));
    console.log(`  главная #${p.main} «${m.name}»  ИНН=${m.inn || '—'}`);

    if (hasInn) { console.log('    FAIL: у дубля есть ИНН — это может быть другое юрлицо'); bad++; continue; }
    if (!mainHasInn) { console.log('    FAIL: у главной карточки нет ИНН — некуда сливать'); bad++; continue; }
    if (links > 0) { console.log(`    FAIL: на дубле ${links} привязок — сначала перенести`); bad++; continue; }
    if (!String(d.name).toLowerCase().includes(p.shouldBe)
        && !String(m.name).toLowerCase().includes(p.shouldBe)) {
      console.log('    FAIL: имена не похожи на ожидаемые — не рискую'); bad++; continue;
    }
    console.log('    OK: пустая, без ИНН, главная с ИНН — можно сливать');
  }

  if (bad) { console.log(`\nПРОВАЛОВ: ${bad} — не применяю`); await pool.end(); process.exit(1); }

  if (!APPLY) {
    console.log('\nDRY-RUN: ничего не изменено. Для записи — --apply');
    await pool.end();
    return;
  }

  console.log('\n=== СЛИЯНИЕ ===');
  let ok = 0, err = 0;
  for (const p of PAIRS) {
    const d = byId.get(p.dup), m = byId.get(p.main);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Написание дубля — в псевдонимы главной карточки
      await client.query(
        `UPDATE suppliers
            SET name_aliases = (
                  CASE WHEN name_aliases IS NULL OR jsonb_array_length(name_aliases) = 0
                       THEN '[]'::jsonb ELSE name_aliases END
                ) || to_jsonb(ARRAY[$2]::text[]),
                updated_at = NOW()
          WHERE id = $1
            AND NOT (CASE WHEN name_aliases IS NULL THEN '[]'::jsonb ELSE name_aliases END ? $2)`,
        [m.id, d.name]);

      // 2. Мягкое удаление дубля + пометка, куда он слит
      await client.query(
        `UPDATE suppliers
            SET deleted_at = NOW(),
                name_aliases = (
                  CASE WHEN name_aliases IS NULL OR jsonb_array_length(name_aliases) = 0
                       THEN '[]'::jsonb ELSE name_aliases END
                ) || to_jsonb(ARRAY[$2]::text[]),
                updated_at = NOW()
          WHERE id = $1`,
        [d.id, `__merged_into:${m.id}`]);

      await client.query('COMMIT');

      // 3. Проверка после коммита — не верим себе на слово
      const chk = await pool.query(
        `SELECT id, deleted_at, name_aliases FROM suppliers WHERE id = ANY($1::int[])`, [[d.id, m.id]]);
      const dupNow = chk.rows.find((r) => r.id === d.id);
      const mainNow = chk.rows.find((r) => r.id === m.id);
      const aliasOk = JSON.stringify(mainNow.name_aliases || []).includes(d.name.replace(/"/g, '\\"'));

      if (!dupNow.deleted_at) throw new Error('дубль не помечен удалённым');
      if (!String(JSON.stringify(mainNow.name_aliases)).toLowerCase().includes(String(d.name).slice(0, 12).toLowerCase())) {
        throw new Error('псевдоним не записался в главную');
      }

      ok++;
      console.log(`  OK  #${d.id} «${d.name}» → псевдоним в #${m.id}, дубль удалён`);
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      err++;
      console.log(`  FAIL #${d.id}: ${e.message.slice(0, 120)}`);
    } finally {
      client.release();
    }
  }

  console.log(`\nИТОГ: слито ${ok}, ошибок ${err}`);
  await pool.end();
  process.exit(err ? 1 : 0);
})();

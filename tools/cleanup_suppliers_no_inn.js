'use strict';
/**
 * Разбор карточек поставщиков без ИНН + слияние живых дублей (Ларина и др.).
 *
 * 1) Пары «без ИНН → с ИНН» по normOrgName — перенос ссылок, alias, soft-delete.
 * 2) Пустые без ИНН (0 docs / payments / contracts / expenses) — soft-delete.
 * 3) С привязками, но без пары по имени — только отчёт (ИНН не выдумываем).
 *
 * Режимы: --dry-run (по умолчанию), --apply
 * БД: DB_HOST / DB_USER / DB_PASSWORD / DB_NAME (как остальные tools).
 */
const path = require('path');
const { Pool } = require(path.resolve(__dirname, '..', 'node_modules', 'pg'));
const { normOrgName } = require(path.resolve(__dirname, '..', 'src', 'services', 'supplier-resolve'));

const APPLY = process.argv.includes('--apply');

/**
 * Пары, которые normOrgName не склеит (инициалы ↔ полное ФИО),
 * но это одно лицо — проверено руками 23.11.2026.
 * dup → main (main предпочтительно с ИНН).
 */
const EXTRA_MERGES = [
  { dup: 542, main: 297, why: 'ИП Ларина Т.В. → ИП Ларина Татьяна Валерьевна (040100483050)' },
  { dup: 38, main: 454, why: 'ИП Гомзякова А.М. → ИП Гомзякова Анна Михайловна (301500780207)' },
  { dup: 58, main: 548, why: 'Гужва К.Ю. → Гужва Кристина Юрьевна (344345512547)' },
  { dup: 458, main: 548, why: 'ИП Гужва К.Ю. → Гужва Кристина Юрьевна (344345512547)' },
];

const pool = new Pool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: process.env.DB_NAME || 'asgard_crm',
});

/** Таблицы с колонкой supplier_id (как в merge-supplier-cards.js). */
const SUPPLIER_ID_TABLES = [
  'doc_registry',
  'payment_invoices',
  'price_records',
  'procurement_items',
  'procurement_invoice_imports',
  'catalog_imports',
  'supplier_contacts',
  'doc_reconciliation_acts',
];

async function tableExists(client, name) {
  const r = await client.query(
    `SELECT 1 FROM information_schema.tables
      WHERE table_schema='public' AND table_name=$1`, [name]);
  return r.rowCount > 0;
}

async function countLinks(client, supplierId, supplierName) {
  const out = {
    docs: 0, payments: 0, contracts: 0, expenses: 0, by_table: {},
  };
  for (const tbl of SUPPLIER_ID_TABLES) {
    if (!(await tableExists(client, tbl))) continue;
    let sql = `SELECT count(*)::int AS n FROM ${tbl} WHERE supplier_id=$1`;
    if (tbl === 'doc_registry') sql += ' AND deleted_at IS NULL';
    const r = await client.query(sql, [supplierId]);
    const n = r.rows[0].n;
    out.by_table[tbl] = n;
    if (tbl === 'doc_registry') out.docs = n;
    if (tbl === 'payment_invoices') out.payments = n;
  }
  if (await tableExists(client, 'contracts')) {
    // contracts: counterparty_id или имя
    const hasCid = await client.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name='contracts' AND column_name='counterparty_id'`);
    let r;
    if (hasCid.rowCount) {
      r = await client.query(
        `SELECT count(*)::int AS n FROM contracts
          WHERE counterparty_id=$1 OR counterparty_name=$2`,
        [supplierId, supplierName]);
    } else {
      r = await client.query(
        `SELECT count(*)::int AS n FROM contracts WHERE counterparty_name=$1`,
        [supplierName]);
    }
    out.contracts = r.rows[0].n;
  }
  if (await tableExists(client, 'work_expenses')) {
    const hasSupId = await client.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name='work_expenses' AND column_name='supplier_id'`);
    let r;
    if (hasSupId.rowCount) {
      r = await client.query(
        `SELECT count(*)::int AS n FROM work_expenses
          WHERE supplier_id=$1 OR supplier=$2`,
        [supplierId, supplierName]);
    } else {
      r = await client.query(
        `SELECT count(*)::int AS n FROM work_expenses WHERE supplier=$1`,
        [supplierName]);
    }
    out.expenses = r.rows[0].n;
  }
  out.total = out.docs + out.payments + out.contracts + out.expenses
    + Object.entries(out.by_table)
      .filter(([t]) => !['doc_registry', 'payment_invoices'].includes(t))
      .reduce((s, [, n]) => s + n, 0);
  return out;
}

async function colExists(client, table, col) {
  const r = await client.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name=$1 AND column_name=$2`,
    [table, col]);
  return r.rowCount > 0;
}

async function migrateRefs(client, fromId, toId, fromName, toName, toInn) {
  let moved = 0;
  for (const tbl of SUPPLIER_ID_TABLES) {
    if (!(await tableExists(client, tbl))) continue;
    const u = await client.query(
      `UPDATE ${tbl} SET supplier_id=$2 WHERE supplier_id=$1`,
      [fromId, toId]);
    moved += u.rowCount;
  }
  // payment_invoices: по supplier_id И по точному имени (как #392 — supplier_id NULL)
  if (await tableExists(client, 'payment_invoices')) {
    const hasInnCol = await colExists(client, 'payment_invoices', 'counterparty_inn');
    const hasUpdated = await colExists(client, 'payment_invoices', 'updated_at');
    const setInn = hasInnCol
      ? `, counterparty_inn = COALESCE(NULLIF(counterparty_inn,''), $4)`
      : '';
    const setUpd = hasUpdated ? `, updated_at = NOW()` : '';
    await client.query(
      `UPDATE payment_invoices
          SET supplier_id=$2,
              supplier_name=$3
              ${setInn}
              ${setUpd}
        WHERE supplier_id=$1
           OR supplier_name=$5`,
      [fromId, toId, toName, toInn || null, fromName]);
  }
  if (await tableExists(client, 'contracts')) {
    const hasCid = await client.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name='contracts' AND column_name='counterparty_id'`);
    if (hasCid.rowCount) {
      await client.query(
        `UPDATE contracts
            SET counterparty_id=$2, counterparty_name=$3
          WHERE counterparty_id=$1 OR counterparty_name=$4`,
        [fromId, toId, toName, fromName]);
    } else {
      await client.query(
        `UPDATE contracts SET counterparty_name=$2 WHERE counterparty_name=$1`,
        [fromName, toName]);
    }
  }
  if (await tableExists(client, 'work_expenses')) {
    const hasSupId = await client.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name='work_expenses' AND column_name='supplier_id'`);
    if (hasSupId.rowCount) {
      await client.query(
        `UPDATE work_expenses
            SET supplier_id=$2, supplier=$3
          WHERE supplier_id=$1 OR supplier=$4`,
        [fromId, toId, toName, fromName]);
    } else {
      await client.query(
        `UPDATE work_expenses SET supplier=$2 WHERE supplier=$1`,
        [fromName, toName]);
    }
  }
  if (await tableExists(client, 'doc_registry') && toInn) {
    await client.query(
      `UPDATE doc_registry
          SET counterparty_inn = COALESCE(NULLIF(counterparty_inn,''), $2),
              updated_at = NOW()
        WHERE supplier_id=$1`,
      [toId, toInn]);
  }
  return moved;
}

async function addAliasAndSoftDelete(client, mainId, dupId, dupName) {
  await client.query(
    `UPDATE suppliers
        SET name_aliases = (
              CASE WHEN name_aliases IS NULL OR jsonb_typeof(name_aliases) <> 'array'
                   THEN '[]'::jsonb ELSE name_aliases END
            ) || to_jsonb(ARRAY[$2]::text[]),
            updated_at = NOW()
      WHERE id = $1
        AND NOT (
          CASE WHEN name_aliases IS NULL OR jsonb_typeof(name_aliases) <> 'array'
               THEN '[]'::jsonb ELSE name_aliases END
        ) ? $2`,
    [mainId, dupName]);
  await client.query(
    `UPDATE suppliers
        SET deleted_at = NOW(),
            name_aliases = (
              CASE WHEN name_aliases IS NULL OR jsonb_typeof(name_aliases) <> 'array'
                   THEN '[]'::jsonb ELSE name_aliases END
            ) || to_jsonb(ARRAY[$2]::text[]),
            updated_at = NOW()
      WHERE id = $1 AND deleted_at IS NULL`,
    [dupId, `__merged_into:${mainId}`]);
}

(async () => {
  console.log(`режим: ${APPLY ? 'APPLY' : 'DRY-RUN'}\n`);
  const client = await pool.connect();
  try {
    // --- все активные без ИНН ---
    const { rows: noInn } = await client.query(
      `SELECT id, name, inn, name_aliases
         FROM suppliers
        WHERE deleted_at IS NULL
          AND (inn IS NULL OR btrim(inn) = '')
        ORDER BY id`);
    console.log(`активных без ИНН: ${noInn.length}`);

    const { rows: withInn } = await client.query(
      `SELECT id, name, inn
         FROM suppliers
        WHERE deleted_at IS NULL
          AND inn IS NOT NULL AND btrim(inn) <> ''`);
    const byNorm = new Map();
    for (const s of withInn) {
      const k = normOrgName(s.name);
      if (!k) continue;
      if (!byNorm.has(k)) byNorm.set(k, []);
      byNorm.get(k).push(s);
    }

    const merges = [];      // {dup, main, links, why}
    const emptyStubs = [];  // {id, name}
    const keepReport = [];  // с привязками, без пары
    const claimed = new Set();

    // 0) ручные пары (инициалы и т.п.)
    for (const ex of EXTRA_MERGES) {
      const { rows } = await client.query(
        `SELECT id, name, inn, deleted_at FROM suppliers WHERE id = ANY($1::int[])`,
        [[ex.dup, ex.main]]);
      const dup = rows.find((r) => r.id === ex.dup);
      const main = rows.find((r) => r.id === ex.main);
      if (!dup || !main) {
        console.log(`EXTRA skip #${ex.dup}→#${ex.main}: карточка не найдена`);
        continue;
      }
      if (dup.deleted_at) {
        console.log(`EXTRA skip #${ex.dup}: уже удалена`);
        continue;
      }
      if (!String(main.inn || '').trim()) {
        console.log(`EXTRA skip #${ex.dup}→#${ex.main}: у main нет ИНН`);
        continue;
      }
      const links = await countLinks(client, dup.id, dup.name);
      merges.push({ dup, main, links, key: 'extra', why: ex.why });
      claimed.add(dup.id);
    }

    for (const s of noInn) {
      if (claimed.has(s.id)) continue;
      const links = await countLinks(client, s.id, s.name);
      const key = normOrgName(s.name);
      const cands = key ? (byNorm.get(key) || []) : [];

      if (cands.length === 1) {
        merges.push({
          dup: s,
          main: cands[0],
          links,
          key,
          why: `normOrgName «${key}»`,
        });
        claimed.add(s.id);
        continue;
      }
      if (cands.length > 1) {
        keepReport.push({
          id: s.id, name: s.name, links, reason: `несколько карточек с ИНН по ключу «${key}»`,
          cands: cands.map((c) => `#${c.id} ${c.inn}`),
        });
        continue;
      }
      if (links.total === 0) {
        emptyStubs.push(s);
      } else {
        keepReport.push({
          id: s.id, name: s.name, links,
          reason: links.by_table.price_records && links.docs + links.payments + links.contracts + links.expenses === 0
            ? 'только price_records (маркетплейс) — не трогаем'
            : 'нет пары с ИНН по имени',
        });
      }
    }

    // дубли без ИНН между собой (одинаковый normOrgName) — сливаем в карточку с большим числом ссылок
    const noInnByNorm = new Map();
    for (const s of noInn) {
      if (claimed.has(s.id)) continue;
      if (emptyStubs.some((e) => e.id === s.id)) continue;
      const k = normOrgName(s.name);
      if (!k) continue;
      if (!noInnByNorm.has(k)) noInnByNorm.set(k, []);
      noInnByNorm.get(k).push(s);
    }
    for (const [k, group] of noInnByNorm) {
      if (group.length < 2) continue;
      // если уже есть карточка с ИНН — выше обработали; здесь оба без ИНН
      const scored = [];
      for (const s of group) {
        const links = await countLinks(client, s.id, s.name);
        // price_records (маркет) не важнее живых docs/pay/contracts/expenses
        const real = links.docs + links.payments + links.contracts + links.expenses;
        scored.push({ s, links, real });
      }
      scored.sort((a, b) => b.real - a.real || b.links.total - a.links.total || a.s.id - b.s.id);
      const main = scored[0].s;
      for (let i = 1; i < scored.length; i++) {
        const dup = scored[i].s;
        if (claimed.has(dup.id) || claimed.has(main.id)) continue;
        merges.push({
          dup,
          main: { id: main.id, name: main.name, inn: main.inn || null },
          links: scored[i].links,
          key: k,
          why: `оба без ИНН, ключ «${k}» → оставляем #${main.id}`,
        });
        claimed.add(dup.id);
        // убрать из keepReport
        const idx = keepReport.findIndex((r) => r.id === dup.id);
        if (idx >= 0) keepReport.splice(idx, 1);
      }
    }

    console.log('\n=== СЛИЯНИЯ ===');
    console.log(`пар: ${merges.length}`);
    for (const m of merges) {
      console.log(
        `  #${m.dup.id} «${m.dup.name}» → #${m.main.id} «${m.main.name}» ИНН ${m.main.inn || '—'}`
        + ` | docs=${m.links.docs} pay=${m.links.payments}`
        + ` ctr=${m.links.contracts} exp=${m.links.expenses}`
        + ` pr=${m.links.by_table.price_records || 0}`
        + ` | ${m.why || m.key}`);
    }

    console.log(`\n=== ПУСТЫШКИ (0 привязок) → soft-delete: ${emptyStubs.length} ===`);
    for (const s of emptyStubs.slice(0, 40)) {
      console.log(`  #${s.id} «${s.name}»`);
    }
    if (emptyStubs.length > 40) console.log(`  ... ещё ${emptyStubs.length - 40}`);

    console.log(`\n=== ОСТАВИТЬ (нужен ручной разбор / ИНН): ${keepReport.length} ===`);
    for (const r of keepReport) {
      console.log(
        `  #${r.id} «${r.name}» | docs=${r.links.docs} pay=${r.links.payments}`
        + ` ctr=${r.links.contracts} exp=${r.links.expenses} — ${r.reason}`
        + (r.cands ? ` [${r.cands.join(', ')}]` : ''));
    }

    if (!APPLY) {
      console.log('\nDRY-RUN: ничего не изменено. Для записи — --apply');
      return;
    }

    console.log('\n=== APPLY ===');
    let mergeOk = 0, mergeFail = 0, stubOk = 0, stubFail = 0;

    for (const m of merges) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await migrateRefs(
          c, m.dup.id, m.main.id, m.dup.name, m.main.name, m.main.inn);
        // убедиться, что на дубле не осталось supplier_id
        for (const tbl of SUPPLIER_ID_TABLES) {
          if (!(await tableExists(c, tbl))) continue;
          let sql = `SELECT count(*)::int AS n FROM ${tbl} WHERE supplier_id=$1`;
          if (tbl === 'doc_registry') sql += ' AND deleted_at IS NULL';
          const left = await c.query(sql, [m.dup.id]);
          if (left.rows[0].n > 0) {
            throw new Error(`${tbl}: осталось ${left.rows[0].n} ссылок на #${m.dup.id}`);
          }
        }
        await addAliasAndSoftDelete(c, m.main.id, m.dup.id, m.dup.name);
        await c.query('COMMIT');

        // post-commit verify
        const v = await pool.query(
          `SELECT id, deleted_at, name_aliases FROM suppliers WHERE id=ANY($1::int[])`,
          [[m.dup.id, m.main.id]]);
        const dupNow = v.rows.find((r) => r.id === m.dup.id);
        const mainNow = v.rows.find((r) => r.id === m.main.id);
        if (!dupNow.deleted_at) throw new Error('дубль не soft-deleted после COMMIT');
        const aliasStr = JSON.stringify(mainNow.name_aliases || []);
        if (!aliasStr.includes(String(m.dup.name).slice(0, 16))) {
          // мягкая проверка: полное имя может содержать спецсимволы JSON
          if (!aliasStr.toLowerCase().includes(normOrgName(m.dup.name).slice(0, 8))) {
            console.log(`  WARN alias check weak for #${m.dup.id}`);
          }
        }
        mergeOk++;
        console.log(`  OK merge #${m.dup.id} → #${m.main.id}`);
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        mergeFail++;
        console.log(`  FAIL merge #${m.dup.id}: ${e.message.slice(0, 160)}`);
      } finally {
        c.release();
      }
    }

    for (const s of emptyStubs) {
      try {
        const u = await pool.query(
          `UPDATE suppliers SET deleted_at=NOW(), updated_at=NOW()
             WHERE id=$1 AND deleted_at IS NULL
               AND (inn IS NULL OR btrim(inn)='')
           RETURNING id`, [s.id]);
        if (u.rowCount !== 1) throw new Error('не обновлено');
        stubOk++;
      } catch (e) {
        stubFail++;
        console.log(`  FAIL stub #${s.id}: ${e.message.slice(0, 80)}`);
      }
    }

    const leftNoInn = await pool.query(
      `SELECT count(*)::int AS n FROM suppliers
        WHERE deleted_at IS NULL AND (inn IS NULL OR btrim(inn)='')`);
    console.log(`\nИТОГ: merge ${mergeOk}/${merges.length} (fail ${mergeFail}),`
      + ` stubs ${stubOk}/${emptyStubs.length} (fail ${stubFail})`);
    console.log(`осталось активных без ИНН: ${leftNoInn.rows[0].n}`
      + ` (из них «оставить»: ${keepReport.length})`);
    if (mergeFail || stubFail) process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
})().catch((e) => {
  console.error('ERR', e);
  process.exit(1);
});

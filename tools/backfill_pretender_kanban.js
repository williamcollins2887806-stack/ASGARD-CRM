#!/usr/bin/env node
'use strict';

/**
 * Бэкфилл карточек канбана для заявок, созданных из звонка без карточки.
 *
 * Дефект 26.11.2026: `call-analyzer.js` создавал pre_tender_requests, но не
 * personal_kanban_cards. Заявки #1032 и #1033 существовали, РП их не видел в
 * «Мой канбан» — только через маркетплейс/список заявок.
 *
 * Только заявки с владельцем (assigned_to NOT NULL) и без открытой карточки.
 * Идемпотентно: повторный запуск ничего не дублирует.
 *
 * Usage:
 *   DATABASE_URL=... node tools/backfill_pretender_kanban.js            # dry-run
 *   DATABASE_URL=... node tools/backfill_pretender_kanban.js --apply
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

async function main() {
  const apply = process.argv.includes('--apply');
  const idsIdx = process.argv.indexOf('--ids');
  const onlyIds = idsIdx !== -1 && process.argv[idsIdx + 1]
    ? String(process.argv[idsIdx + 1]).split(',').map((v) => parseInt(v.trim(), 10)).filter(Number.isFinite)
    : null;
  const cs = process.env.DATABASE_URL;
  if (!cs) {
    console.error('нужен DATABASE_URL');
    process.exit(2);
  }

  const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
  const personalKanban = require(path.join(ROOT, 'src/routes/personal-kanban'));
  const pool = new Pool({ connectionString: cs });

  try {
    const params = [];
    let idFilter = '';
    if (onlyIds && onlyIds.length) {
      params.push(onlyIds);
      idFilter = ` AND pt.id = ANY($${params.length}::int[])`;
    }
    const { rows } = await pool.query(
      `SELECT pt.id, pt.assigned_to, pt.status, pt.customer_name,
              COALESCE(NULLIF(pt.work_title, ''), NULLIF(pt.customer_name, ''), 'Заявка') AS title
         FROM pre_tender_requests pt
         LEFT JOIN personal_kanban_cards k
           ON k.entity_kind = 'pre_tender'
          AND k.entity_id = pt.id
          AND k.owner_user_id = pt.assigned_to
          AND k.is_closed = false
        WHERE pt.assigned_to IS NOT NULL
          AND k.id IS NULL
          AND COALESCE(pt.status, '') NOT IN ('rejected', 'expired')
          ${idFilter}
        ORDER BY pt.id`,
      params
    );

    if (!rows.length) {
      console.log('Нечего чинить: у всех назначенных заявок карточки на месте.');
      return;
    }

    console.log(`Заявок без карточки канбана: ${rows.length}`);
    for (const r of rows) {
      console.log(`  #${r.id}  ${r.status}  owner=${r.assigned_to}  ${r.title.slice(0, 60)}`);
    }

    if (!apply) {
      console.log('\nЭто dry-run. Повторите с --apply, чтобы создать карточки.');
      return;
    }

    let made = 0;
    for (const r of rows) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const sub = await personalKanban.ensureDefaultSubstages(
          client, r.assigned_to, 'pre_tender', 'new');
        const ins = await client.query(
          `INSERT INTO personal_kanban_cards
              (owner_user_id, flow_type, entity_kind, entity_id, current_main_status, current_substage_id)
            VALUES ($1, 'pre_tender', 'pre_tender', $2, 'new', $3)
            ON CONFLICT (owner_user_id, entity_kind, entity_id)
              DO UPDATE SET is_closed = false, last_moved_at = NOW(), updated_at = NOW()
            RETURNING id, (xmax = 0) AS is_new`,
          [r.assigned_to, r.id, sub]
        );
        const card = ins.rows[0];
        if (card && card.is_new) {
          await client.query(
            `INSERT INTO personal_kanban_card_history
                (card_id, to_main_status, moved_by, action, note)
              VALUES ($1, 'new', $2, 'create', $3)`,
            [card.id, r.assigned_to, `Бэкфилл: заявка #${r.id} из звонка без карточки`]
          );
        }
        await client.query('COMMIT');
        made += 1;
        console.log(`  + карточка #${card.id} для заявки #${r.id}`);
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(`  FAIL #${r.id}: ${e.message}`);
      } finally {
        client.release();
      }
    }
    console.log(`\nСоздано карточек: ${made}`);
  } finally {
    await pool.end();
  }
}

main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });

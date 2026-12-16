'use strict';
/**
 * Импорт FaceKit → склад CRM (клон по умолчанию).
 *
 *   node tools/facekit_normalize.js
 *   node tools/import_facekit_warehouse.js --dry-run --db=asgard_crm_test
 *   node tools/import_facekit_warehouse.js --apply --db=asgard_crm_test --phase=all
 *
 * Фазы: positions | history | materials | ai | all
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');
const { personMatchKey, extractPersonName, s } = require('./facekit_lib');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const DRY = args.includes('--dry-run') || !APPLY;
const DB = (args.find((a) => a.startsWith('--db=')) || '--db=asgard_crm_test').split('=')[1];
const PHASE = (args.find((a) => a.startsWith('--phase=')) || '--phase=all').split('=')[1];
const DATA = (args.find((a) => a.startsWith('--data=')) || '').split('=')[1]
  || path.join(__dirname, '..', 'tests', 'reports', 'facekit-normalized.json');
const ACTOR_LOGIN = (args.find((a) => a.startsWith('--actor=')) || '--actor=a.pantuzenko').split('=')[1];

function want(phase) {
  return PHASE === 'all' || PHASE === phase;
}

function uuid() {
  return crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex').replace(
    /(.{8})(.{4})(.{4})(.{4})(.{12})/,
    '$1-$2-$3-$4-$5'
  );
}

async function main() {
  if (!fs.existsSync(DATA)) {
    console.error('Нет данных. Сначала: node tools/facekit_normalize.js');
    process.exit(1);
  }
  const data = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const client = new Client({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
    database: DB,
  });
  await client.connect();

  const report = {
    mode: DRY ? 'dry-run' : 'apply',
    db: DB,
    phase: PHASE,
    started_at: new Date().toISOString(),
    match: {},
    positions: { created: 0, updated: 0, skipped: 0 },
    history: { requests: 0, issues: 0, returns: 0, status: 0, skipped: 0, unmatched_holder: [] },
    materials: { products_created: 0, products_reused: 0, receipts: 0, issues: 0 },
    ai_enqueued: 0,
    holders: { matched: 0, unmatched: [] },
  };

  try {
    const actor = await resolveActor(client, ACTOR_LOGIN);
    const mainWh = await resolveMainWarehouse(client);
    const catMap = await loadCategories(client);
    const users = await loadUsers(client);
    report.actor_id = actor.id;
    report.warehouse_id = mainWh.id;

    const eqIndex = await buildEquipmentIndex(client);
    report.match.before = {
      equipment_total: eqIndex.byId.size,
      by_facekit: eqIndex.byFacekit.size,
    };

    // holder preview
    const holderKeys = new Set();
    for (const p of data.positions) {
      if (p.responsible_key) holderKeys.add(p.responsible_key);
    }
    for (const h of data.history) {
      if (h.from_person_key) holderKeys.add(h.from_person_key);
      if (h.to_person_key) holderKeys.add(h.to_person_key);
    }
    for (const k of holderKeys) {
      const u = matchUser(users, k);
      if (u) report.holders.matched++;
      else report.holders.unmatched.push(k);
    }

    if (want('positions')) {
      await phasePositions(client, data, {
        DRY, actor, mainWh, catMap, users, eqIndex, report,
      });
    }
    if (want('history')) {
      await phaseHistory(client, data, {
        DRY, actor, mainWh, users, eqIndex, report,
      });
    }
    // снимок статусов — до materials, чтобы сбой расходников не оставлял историю «как есть»
    if (want('positions') || want('history') || want('snapshot')) {
      await phaseFinalSnapshot(client, data, { DRY, mainWh, users, eqIndex, report });
    }
    if (want('materials')) {
      await phaseMaterials(client, data, {
        DRY, actor, mainWh, report,
      });
    }
    if (want('ai')) {
      await phaseAiEnqueue(client, eqIndex, { DRY, report });
    }

    report.finished_at = new Date().toISOString();
    const out = path.join(__dirname, '..', 'tests', 'reports',
      `FACEKIT-IMPORT-${new Date().toISOString().slice(0, 10)}.json`);
    fs.writeFileSync(out, JSON.stringify(report, null, 2), 'utf8');
    console.log(JSON.stringify({
      mode: report.mode,
      db: report.db,
      positions: report.positions,
      history: report.history,
      materials: report.materials,
      ai_enqueued: report.ai_enqueued,
      holders_matched: report.holders.matched,
      holders_unmatched: report.holders.unmatched.length,
      unmatched_sample: report.holders.unmatched.slice(0, 15),
      report: out,
    }, null, 2));
  } finally {
    await client.end();
  }
}

async function resolveActor(client, login) {
  const r = await client.query(
    `SELECT id, name, login, role FROM users WHERE login=$1 AND COALESCE(is_active,true)=true LIMIT 1`,
    [login]
  );
  if (r.rows[0]) return r.rows[0];
  const a = await client.query(
    `SELECT id, name, login, role FROM users WHERE role='ADMIN' AND COALESCE(is_active,true)=true ORDER BY id LIMIT 1`
  );
  if (!a.rows[0]) throw new Error('no actor user');
  return a.rows[0];
}

async function resolveMainWarehouse(client) {
  const r = await client.query(
    `SELECT id, name FROM warehouses WHERE is_active AND is_main ORDER BY id LIMIT 1`
  );
  if (!r.rows[0]) throw new Error('no main warehouse');
  return r.rows[0];
}

async function loadCategories(client) {
  const r = await client.query(`SELECT id, name FROM equipment_categories`);
  const map = new Map();
  for (const row of r.rows) map.set(String(row.name).toLowerCase(), row.id);
  return map;
}

async function loadUsers(client) {
  // inactive тоже: история FaceKit ссылается на сотрудников, которых могли отключить
  const r = await client.query(
    `SELECT id, name, login, is_active FROM users WHERE COALESCE(is_blocked,false)=false`
  );
  return r.rows.map((u) => ({
    ...u,
    key: personMatchKey(u.name),
    keyFull: s(u.name).toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim(),
  }));
}

function matchUser(users, key) {
  if (!key) return null;
  const k = String(key).toLowerCase().replace(/ё/g, 'е').trim();
  let hit = users.find((u) => u.key === k);
  if (hit) return hit;
  hit = users.find((u) => u.keyFull === k || u.keyFull.startsWith(k + ' ') || k.startsWith(u.key + ' '));
  if (hit) return hit;
  const parts = k.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    hit = users.find((u) => {
      const up = u.keyFull.split(/\s+/);
      return up[0] === parts[0] && up[1] === parts[1];
    });
    if (hit) return hit;
    // фамилия + имя без отчества / с лишними пробелами
    hit = users.find((u) => {
      const up = u.keyFull.split(/\s+/);
      return up[0] === parts[0] && (up[1] || '').startsWith(parts[1].slice(0, 4));
    });
  }
  if (!hit && parts.length >= 1) {
    hit = users.find((u) => u.keyFull.split(/\s+/)[0] === parts[0] && parts[1] && u.keyFull.includes(parts[1]));
  }
  return hit || null;
}

async function buildEquipmentIndex(client) {
  const r = await client.query(`
    SELECT id, name, brand, model, inventory_number, barcode, qr_code, status,
           purchase_price, current_holder_id, warehouse_id, notes, attrs, market_card_key
    FROM equipment WHERE deleted_at IS NULL`);
  const byId = new Map();
  const byFacekit = new Map();
  const byBarcode = new Map();
  const byInv = new Map();
  for (const row of r.rows) {
    byId.set(row.id, row);
    const fk = row.attrs && row.attrs.facekit_id != null ? Number(row.attrs.facekit_id) : null;
    if (Number.isFinite(fk)) byFacekit.set(fk, row.id);
    if (row.barcode) byBarcode.set(String(row.barcode).toLowerCase(), row.id);
    if (row.qr_code) byBarcode.set(String(row.qr_code).toLowerCase(), row.id);
    if (row.inventory_number) byInv.set(String(row.inventory_number).toLowerCase(), row.id);
  }
  return { byId, byFacekit, byBarcode, byInv };
}

function findEquipment(eqIndex, pos) {
  if (eqIndex.byFacekit.has(pos.facekit_id)) return eqIndex.byFacekit.get(pos.facekit_id);
  if (pos.qr) {
    const id = eqIndex.byBarcode.get(String(pos.qr).toLowerCase())
      || eqIndex.byInv.get(String(pos.qr).toLowerCase());
    if (id) return id;
  }
  if (pos.inventory_no) {
    const id = eqIndex.byInv.get(String(pos.inventory_no).toLowerCase())
      || eqIndex.byBarcode.get(String(pos.inventory_no).toLowerCase());
    if (id) return id;
  }
  return null;
}

function buildAttrs(pos, prevAttrs) {
  const attrs = Object.assign({}, prevAttrs && typeof prevAttrs === 'object' ? prevAttrs : {});
  attrs.facekit_id = pos.facekit_id;
  if (pos.qr) attrs.facekit_qr = pos.qr;
  attrs.facekit_name_raw = pos.name_raw;
  attrs.location_site = pos.location_site || 'unknown';
  if (pos.location_label) attrs.location_label = pos.location_label;
  if (pos.purchase_price) {
    attrs.price_source = attrs.price_source || 'file';
  }
  return attrs;
}

function buildNotes(pos) {
  const parts = [];
  if (pos.location_note) parts.push(pos.location_note);
  if (pos.status_reason) parts.push(pos.status_reason);
  if (pos.comment) parts.push(pos.comment);
  parts.push(`FaceKit#${pos.facekit_id}`);
  return parts.join(' · ');
}

async function phasePositions(client, data, ctx) {
  const { DRY, actor, mainWh, catMap, users, eqIndex, report } = ctx;
  for (const pos of data.positions) {
    const catId = catMap.get(String(pos.category_crm || '').toLowerCase()) || null;
    const existingId = findEquipment(eqIndex, pos);
    const holder = pos.status === 'issued' ? matchUser(users, pos.responsible_key) : null;
    if (pos.status === 'issued' && pos.responsible_key && !holder) {
      if (!report.history.unmatched_holder.includes(pos.responsible_key)) {
        report.history.unmatched_holder.push(pos.responsible_key);
      }
    }

    const inv = pos.qr || pos.inventory_no || `FK-${pos.facekit_id}`;
    const barcode = pos.qr || null;
    const whId = pos.status === 'on_warehouse' || pos.status === 'broken' ? mainWh.id : null;
    const price = pos.purchase_price;

    if (existingId) {
      report.positions.updated++;
      if (DRY) continue;
      const prev = eqIndex.byId.get(existingId) || {};
      const attrs = buildAttrs(pos, prev.attrs);
      await client.query(
        `UPDATE equipment SET
           name=$2, brand=COALESCE($3, brand), category_id=COALESCE($4, category_id),
           inventory_number=COALESCE(NULLIF(inventory_number,''), $5),
           barcode=COALESCE($6, barcode),
           purchase_price=CASE
             WHEN $7::numeric IS NOT NULL AND $7::numeric > 0
               AND (purchase_price IS NULL OR purchase_price <= 0) THEN $7::numeric
             ELSE purchase_price END,
           notes=$8,
           attrs=$9::jsonb,
           updated_at=NOW()
         WHERE id=$1`,
        [
          existingId, pos.name_canonical, pos.brand, catId, inv, barcode, price,
          buildNotes(pos), JSON.stringify(attrs),
        ]
      );
      eqIndex.byFacekit.set(pos.facekit_id, existingId);
      const row = eqIndex.byId.get(existingId) || { id: existingId };
      row.name = pos.name_canonical;
      row.attrs = attrs;
      eqIndex.byId.set(existingId, row);
    } else {
      report.positions.created++;
      if (DRY) {
        // placeholder negative id for dry index
        eqIndex.byFacekit.set(pos.facekit_id, -pos.facekit_id);
        continue;
      }
      const qrUuid = uuid();
      const attrs = buildAttrs(pos, {});
      const status = 'on_warehouse'; // финальный статус в phaseFinalSnapshot
      // created_at/updated_at: после phaseHistory бэкапим из finished_at (см. _facekit_backfill_card_dates.js).
      // Сейчас ставим NOW() — карточка появляется в CRM в момент импорта.
      const r = await client.query(
        `INSERT INTO equipment (
           name, category_id, inventory_number, barcode, qr_uuid, qr_code,
           brand, purchase_price, book_value, status, warehouse_id,
           condition, notes, attrs, created_by, created_at, updated_at
         ) VALUES (
           $1,$2,$3,$4,$5::uuid,$6,$7,$8,$8,$9,$10,$11,$12,$13::jsonb,$14,NOW(),NOW()
         ) RETURNING id`,
        [
          pos.name_canonical, catId, inv, barcode, qrUuid, qrUuid,
          pos.brand, price, status, mainWh.id,
          pos.status === 'broken' ? 'broken' : 'good',
          buildNotes(pos), JSON.stringify(attrs), actor.id,
        ]
      );
      const id = r.rows[0].id;
      eqIndex.byFacekit.set(pos.facekit_id, id);
      eqIndex.byId.set(id, {
        id, name: pos.name_canonical, attrs, purchase_price: price, status,
      });
      if (barcode) eqIndex.byBarcode.set(String(barcode).toLowerCase(), id);
      eqIndex.byInv.set(String(inv).toLowerCase(), id);
    }
  }
}

async function movementExists(client, moveId) {
  const marker = `facekit_move:${moveId}`;
  const r = await client.query(
    `SELECT id FROM equipment_movements WHERE notes ILIKE $1 LIMIT 1`,
    [`%${marker}%`]
  );
  return !!r.rows[0];
}

async function phaseHistory(client, data, ctx) {
  const { DRY, actor, mainWh, users, eqIndex, report } = ctx;
  const completed = data.history.filter((h) => h.status === 'COMPLETED' && h.type === 'INSTRUMENT');

  for (const h of completed) {
    const eqId = h.facekit_id != null ? eqIndex.byFacekit.get(h.facekit_id) : null;
    if (eqId == null) {
      report.history.skipped++;
      continue;
    }
    const dryPlaceholder = DRY && eqId < 0;
    if (!DRY) {
      const exists = await movementExists(client, h.move_id);
      if (exists) {
        report.history.skipped++;
        continue;
      }
    }

    const when = h.finished_at || h.started_at || new Date().toISOString();
    const marker = `facekit_move:${h.move_id}`;
    const noteParts = [marker];
    if (h.comment_from) noteParts.push(h.comment_from);
    if (h.comment_to) noteParts.push(h.comment_to);
    if (h.to_site && h.to_site !== 'unknown') noteParts.push(`site=${h.to_site}`);
    if (h.from_site && h.from_site !== 'unknown') noteParts.push(`from_site=${h.from_site}`);
    const notes = noteParts.join(' · ');

    const kind = h.kind;
    if (kind === 'issue' || kind === 'assign' || kind === 'reassign') {
      const holder = matchUser(users, h.to_person_key);
      if (!holder) {
        if (h.to_person_key && !report.history.unmatched_holder.includes(h.to_person_key)) {
          report.history.unmatched_holder.push(h.to_person_key);
        }
        // всё равно пишем movement без holder если нет user
      }
      report.history.issues++;
      if (kind === 'issue' || kind === 'assign') report.history.requests++;
      if (DRY || dryPlaceholder) continue;

      let requesterId = matchUser(users, h.from_person_key)?.id || actor.id;
      if (kind === 'issue' || kind === 'assign') {
        await client.query(
          `INSERT INTO equipment_requests (
             request_type, requester_id, equipment_id, target_holder_id, quantity,
             notes, status, processed_by, processed_at, created_at
           ) VALUES (
             'issue', $1, $2, $3, 1, $4, 'approved', $5, $6::timestamptz, $6::timestamptz
           )`,
          [requesterId, eqId, holder ? holder.id : null, notes, actor.id, when]
        );
      }
      await client.query(
        `INSERT INTO equipment_movements (
           equipment_id, movement_type, from_warehouse_id, to_holder_id,
           notes, confirmed, confirmed_at, created_by, created_at
         ) VALUES ($1,'issue',$2,$3,$4,true,$5::timestamptz,$6,$5::timestamptz)`,
        [eqId, mainWh.id, holder ? holder.id : null, notes, when, actor.id]
      );
      if (holder) {
        await client.query(
          `UPDATE equipment SET status='issued', current_holder_id=$2, warehouse_id=NULL, updated_at=$3::timestamptz WHERE id=$1`,
          [eqId, holder.id, when]
        );
      }
    } else if (kind === 'return' || kind === 'return_like') {
      const fromHolder = matchUser(users, h.from_person_key);
      report.history.returns++;
      if (DRY || dryPlaceholder) continue;
      await client.query(
        `INSERT INTO equipment_movements (
           equipment_id, movement_type, from_holder_id, to_warehouse_id,
           notes, confirmed, confirmed_at, created_by, created_at
         ) VALUES ($1,'return',$2,$3,$4,true,$5::timestamptz,$6,$5::timestamptz)`,
        [eqId, fromHolder ? fromHolder.id : null, mainWh.id, notes, when, actor.id]
      );
      const site = h.to_site && h.to_site !== 'unknown' ? h.to_site : null;
      await client.query(
        `UPDATE equipment SET
           status='on_warehouse', current_holder_id=NULL, warehouse_id=$2,
           attrs = COALESCE(attrs,'{}'::jsonb) || CASE WHEN $3::text IS NULL THEN '{}'::jsonb
             ELSE jsonb_build_object('location_site',$3::text) END,
           updated_at=$4::timestamptz
         WHERE id=$1`,
        [eqId, mainWh.id, site, when]
      );
    } else if (kind === 'to_broken' || kind === 'to_written_off') {
      report.history.status++;
      if (DRY || dryPlaceholder) continue;
      const st = kind === 'to_broken' ? 'broken' : 'written_off';
      await client.query(
        `INSERT INTO equipment_movements (
           equipment_id, movement_type, to_warehouse_id, notes, confirmed, confirmed_at, created_by, created_at
         ) VALUES ($1,$2,$3,$4,true,$5::timestamptz,$6,$5::timestamptz)`,
        [eqId, st === 'broken' ? 'transfer' : 'write_off', mainWh.id, notes, when, actor.id]
      );
      await client.query(
        `UPDATE equipment SET status=$2,
           condition=CASE WHEN $2='broken' THEN 'broken' ELSE condition END,
           written_off_reason=CASE WHEN $2='written_off' THEN $3 ELSE written_off_reason END,
           written_off_date=CASE WHEN $2='written_off' THEN ($4::timestamptz)::date ELSE written_off_date END,
           written_off_by=CASE WHEN $2='written_off' THEN $5 ELSE written_off_by END,
           updated_at=$4::timestamptz
         WHERE id=$1`,
        [eqId, st, h.comment_from || h.to_status || st, when, actor.id]
      );
    } else if (kind === 'intake') {
      report.history.status++;
      if (DRY || dryPlaceholder) continue;
      await client.query(
        `INSERT INTO equipment_movements (
           equipment_id, movement_type, to_warehouse_id, notes, confirmed, confirmed_at, created_by, created_at
         ) VALUES ($1,'transfer',$2,$3,true,$4::timestamptz,$5,$4::timestamptz)`,
        [eqId, mainWh.id, notes + ' · intake', when, actor.id]
      );
    } else {
      report.history.skipped++;
    }
  }
}

async function phaseFinalSnapshot(client, data, ctx) {
  const { DRY, mainWh, users, eqIndex, report } = ctx;
  if (!report.final_snapshot) report.final_snapshot = { applied: 0 };
  for (const pos of data.positions) {
    const eqId = eqIndex.byFacekit.get(pos.facekit_id);
    if (!eqId || eqId < 0) continue;
    report.final_snapshot.applied++;
    if (DRY) continue;
    const holder = pos.status === 'issued' ? matchUser(users, pos.responsible_key) : null;
    const whId = (pos.status === 'on_warehouse' || pos.status === 'broken') ? mainWh.id : null;
    const attrsPatch = {
      location_site: pos.location_site || 'unknown',
      location_label: pos.location_label || null,
      facekit_id: pos.facekit_id,
    };
    await client.query(
      `UPDATE equipment SET
         status=$2::varchar,
         current_holder_id=$3::int,
         warehouse_id=$4::int,
         condition=CASE WHEN $2::text='broken' THEN 'broken' ELSE COALESCE(condition,'good') END,
         written_off_reason=CASE WHEN $2::text='written_off' THEN COALESCE($5::text, written_off_reason) ELSE written_off_reason END,
         notes=$6::text,
         attrs = COALESCE(attrs,'{}'::jsonb) || $7::jsonb,
         purchase_price=CASE
           WHEN $8::numeric IS NOT NULL AND $8::numeric > 0
             AND (purchase_price IS NULL OR purchase_price <= 0) THEN $8::numeric
           ELSE purchase_price END,
         updated_at=NOW()
       WHERE id=$1::int`,
      [
        eqId,
        pos.status,
        holder ? holder.id : null,
        whId,
        pos.status_reason,
        buildNotes(pos),
        JSON.stringify(attrsPatch),
        pos.purchase_price,
      ]
    );
  }
}

async function phaseMaterials(client, data, ctx) {
  const { DRY, actor, mainWh, report } = ctx;
  for (const mat of data.materials || []) {
    const name = mat.name_canonical;
    if (!name) continue;
    let productId = null;
    const found = await client.query(
      `SELECT id FROM products WHERE deleted_at IS NULL AND lower(trim(name))=lower(trim($1)) ORDER BY id LIMIT 1`,
      [name]
    );
    if (found.rows[0]) {
      productId = found.rows[0].id;
      report.materials.products_reused++;
      if (!DRY) {
        await client.query(
          `UPDATE products SET
             is_consumable=true,
             attrs = COALESCE(attrs,'{}'::jsonb) || jsonb_build_object(
               'location_site', COALESCE($2::text,'unknown'),
               'facekit_material', true,
               'facekit_name_raw', $3::text
             ),
             updated_at=NOW()
           WHERE id=$1`,
          [productId, mat.location_site || 'unknown', mat.name_raw || name]
        );
      }
    } else {
      report.materials.products_created++;
      if (!DRY) {
        const ins = await client.query(
          `INSERT INTO products (
             name, unit, is_consumable, created_from, created_by, attrs, created_at, updated_at
           ) VALUES ($1,$2,true,'import',$3,$4::jsonb,NOW(),NOW())
           RETURNING id`,
          [
            name,
            mat.unit || 'шт',
            actor.id,
            JSON.stringify({
              location_site: mat.location_site || 'unknown',
              facekit_material: true,
              facekit_name_raw: mat.name_raw || name,
              brand: mat.brand || null,
            }),
          ]
        );
        productId = ins.rows[0].id;
      }
    }

    // net from COMPLETED materials moves: assign/issue → need receipt then issue
    const moves = (data.history || []).filter(
      (h) => h.type === 'MATERIALS' && h.status === 'COMPLETED'
        && s(h.name_canonical).toLowerCase() === s(name).toLowerCase()
    );
    let receiptQty = 0;
    let issueQty = 0;
    for (const m of moves) {
      const q = Number(m.qty) || 1;
      if (m.kind === 'intake' || (m.to_wh && !m.from_wh && !m.to_person_raw)) receiptQty += q;
      else if (m.to_person_raw || m.kind === 'assign' || m.kind === 'issue') {
        receiptQty += q;
        issueQty += q;
      } else if (m.kind === 'return') {
        receiptQty += q;
      } else {
        receiptQty += q;
      }
    }
    if (receiptQty <= 0) receiptQty = 1;

    if (!DRY && productId) {
      const marker = `facekit_material:${s(name).toLowerCase()}`;
      const exists = await client.query(
        `SELECT id FROM stock_movements WHERE reason ILIKE $1 AND product_id=$2 LIMIT 1`,
        [`%${marker}%`, productId]
      );
      if (!exists.rows[0]) {
        await adjustStock(client, {
          productId, warehouseId: mainWh.id, qty: receiptQty, type: 'receipt',
          reason: `${marker} · импорт FaceKit MATERIALS`, userId: actor.id,
        });
        report.materials.receipts++;
        if (issueQty > 0) {
          const holders = [...new Set(moves.map((m) => m.to_person_name).filter(Boolean))];
          await adjustStock(client, {
            productId, warehouseId: mainWh.id, qty: Math.min(issueQty, receiptQty), type: 'issue',
            reason: `${marker} · выдано: ${holders.join(', ') || 'лицо из FaceKit'}`,
            userId: actor.id,
          });
          report.materials.issues++;
        }
        if (mat.purchase_price) {
          await client.query(
            `INSERT INTO price_records (product_id, item_name, unit, unit_price, source, notes, recorded_by, recorded_at)
             VALUES ($1,$2,$3,$4,'manual',$5,$6,NOW())`,
            [productId, name, mat.unit || 'шт', mat.purchase_price, 'FaceKit file', actor.id]
          );
          await client.query(
            `UPDATE products SET attrs = COALESCE(attrs,'{}'::jsonb) || jsonb_build_object('price_source','file') WHERE id=$1`,
            [productId]
          );
        }
      }
    } else if (DRY) {
      report.materials.receipts++;
      if (issueQty > 0) report.materials.issues++;
    }
  }
}

async function adjustStock(client, { productId, warehouseId, qty, type, reason, userId }) {
  // upsert stock row
  const cur = await client.query(
    `SELECT id, quantity FROM stock WHERE product_id=$1 AND warehouse_id=$2 AND location_id IS NULL LIMIT 1`,
    [productId, warehouseId]
  );
  let next;
  if (!cur.rows[0]) {
    next = type === 'issue' ? 0 : qty;
    if (type === 'issue') {
      // ensure receipt capacity — create with 0 then fail soft
      await client.query(
        `INSERT INTO stock (product_id, warehouse_id, location_id, quantity, reserved_qty)
         VALUES ($1,$2,NULL,$3,0)`,
        [productId, warehouseId, qty]
      );
      next = 0;
    } else {
      await client.query(
        `INSERT INTO stock (product_id, warehouse_id, location_id, quantity, reserved_qty)
         VALUES ($1,$2,NULL,$3,0)`,
        [productId, warehouseId, qty]
      );
    }
  } else {
    const q0 = Number(cur.rows[0].quantity) || 0;
    next = type === 'issue' ? Math.max(0, q0 - qty) : q0 + qty;
    await client.query(`UPDATE stock SET quantity=$2 WHERE id=$1`, [cur.rows[0].id, next]);
  }
  await client.query(
    `INSERT INTO stock_movements (
       product_id, from_warehouse_id, to_warehouse_id, qty, unit, movement_type, ref_type, reason, created_by, created_at
     ) VALUES (
       $1::int,
       CASE WHEN $2::text='issue' THEN $3::int ELSE NULL END,
       CASE WHEN $2::text='receipt' THEN $3::int ELSE NULL END,
       $4::numeric,'шт',$2::text,'manual',$5::text,$6::int,NOW()
     )`,
    [productId, type, warehouseId, qty, reason, userId]
  );
}

async function phaseAiEnqueue(client, eqIndex, ctx) {
  const { DRY, report } = ctx;
  // enqueue for equipment without market_card_key / description
  const r = await client.query(`
    SELECT id FROM equipment
    WHERE deleted_at IS NULL
      AND (
        market_card_key IS NULL OR btrim(COALESCE(market_card_key,'')) = ''
        OR NULLIF(btrim(COALESCE(attrs->>'description_ai','')),'') IS NULL
      )
      AND attrs ? 'facekit_id'
    ORDER BY id
    LIMIT 2000`);
  for (const row of r.rows) {
    report.ai_enqueued += 2;
    if (DRY) continue;
    await enqueue(client, 'equipment', row.id, 'assign_key');
    await enqueue(client, 'equipment', row.id, 'description');
  }
  const p = await client.query(`
    SELECT id FROM products
    WHERE deleted_at IS NULL AND is_consumable=true
      AND attrs->>'facekit_material' = 'true'
      AND (
        market_card_key IS NULL OR btrim(COALESCE(market_card_key,''))=''
        OR NULLIF(btrim(COALESCE(attrs->>'description_ai','')),'') IS NULL
      )
    LIMIT 500`);
  for (const row of p.rows) {
    report.ai_enqueued += 2;
    if (DRY) continue;
    await enqueue(client, 'product', row.id, 'assign_key');
    await enqueue(client, 'product', row.id, 'description');
  }
}

async function enqueue(client, entityType, entityId, jobType) {
  const exist = await client.query(
    `SELECT id FROM market_ai_jobs
     WHERE status IN ('pending','running','blocked')
       AND job_type=$1 AND entity_type=$2 AND entity_id=$3 LIMIT 1`,
    [jobType, entityType, entityId]
  );
  if (exist.rows[0]) return;
  await client.query(
    `INSERT INTO market_ai_jobs (entity_type, entity_id, job_type, status, payload)
     VALUES ($1,$2,$3,'pending','{}'::jsonb)`,
    [entityType, entityId, jobType]
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

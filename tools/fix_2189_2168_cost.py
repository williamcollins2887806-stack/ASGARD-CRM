#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Чинит занижение себеса:

#2189 МНКТ — 120 т утилизации шлама = 0 ₽ + stale analysis_crew.
  Тариф: ЭКОПРОМ 7 200 ₽/м³ (price_records); для донного шлама 1 т ≈ 1 м³.
#2168 АЭМ — после закрытия просчёта снялся двойной учёт утилизации (E1+G8),
  себес честный ~21.7M; возвращаем подачу по НМЦК 32 459 105.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
import paramiko

REMOTE = "/var/www/asgard-crm"
NMCK_2168 = 32_459_105.0
DISPOSE_PRICE = 7_200.0  # ЭКОПРОМ, ₽/м³ ≈ ₽/т для донного шлама
TICKET = 17_000
FREIGHT = 45_000
CONS_PS = 2_300

NODE = r"""
const path = require('path');
const fs = require('fs');
process.chdir(args.root);
const smeta = require(path.join(args.root, 'src/services/asgard-smeta.js'));

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (d == null ? 0 : d);
}
function findRow(rows, code) {
  return (rows || []).find((r) => r && String(r.code || '').toUpperCase() === code);
}
function setLine(rows, code, patch) {
  const r = findRow(rows, code);
  if (!r) return null;
  Object.assign(r, patch);
  r.override = true;
  return r;
}
function physicalPeople(crew) {
  let n = 0;
  for (const c of crew || []) {
    const count = num(c.count);
    if (count <= 0) continue;
    const code = String(c.role_code || c.code || '');
    const spd = num(c.shifts_per_day, 1);
    if (['itr', 'safety', 'pto', 'observer'].includes(code)) n += count;
    else n += count * Math.max(1, spd || 1);
  }
  return Math.max(1, Math.round(n));
}
function loadEnv() {
  const env = {};
  for (const line of fs.readFileSync(path.join(args.root, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_0-9]+)=(.*)$/);
    if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
  return env;
}
async function pg() {
  const { Client } = require(path.join(args.root, 'node_modules/pg'));
  const env = loadEnv();
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard', password: env.DB_PASSWORD,
    database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();
  return c;
}
async function equipmentCatalog(c) {
  const eqRes = await c.query(
    'SELECT id, name, purchase_price, useful_life_months, salvage_value, book_value '
    + 'FROM equipment WHERE is_active IS NOT FALSE');
  return eqRes.rows.map((e) => ({
    id: e.id, name: e.name,
    purchase_price: Number(e.purchase_price) || 0,
    useful_life_months: Number(e.useful_life_months) || 0,
    salvage_value: Number(e.salvage_value) || 0,
    book_value: Number(e.book_value) || 0
  }));
}
function stripMarkupLock(est) {
  if (!est.params) est.params = {};
  delete est.params.markup_locked;
  delete est.params.markup_chosen;
  delete est.params.markup;
  delete est.params.markup_multiplier;
}
function dedupeUtilEG(out) {
  const utilName = /илосос|утилиз|экопром|полигон/i;
  let eSum = 0, gUtil = 0;
  for (const row of out.rows || []) {
    if (!row || row.kind !== 'line') continue;
    const n = String(row.name || '');
    if (row.section === 'E' && utilName.test(n)) eSum += num(row.sum);
    if (row.section === 'G' && utilName.test(n)) gUtil += num(row.sum);
  }
  if (eSum > 0 && gUtil > 0) {
    for (const row of out.rows || []) {
      if (row && row.kind === 'line' && row.section === 'G' && utilName.test(String(row.name || ''))) {
        row.price = 0; row.sum = 0; row.qty = 0; row.override = true;
        row.note = (row.note || '') + ' (сумма в E1, без двойного учёта)';
      }
    }
    stripMarkupLock(out);
    out = smeta.recalcAsgardSmeta(out);
    stripMarkupLock(out);
  }
  return out;
}
function anchorNmck(out, nmck) {
  const t0 = out.totals || {};
  const cost = num(t0.cost);
  const materials = num(t0.materials);
  const equipment = num(t0.equipment);
  const matMu = num((out.params || {}).material_markup, 1.25);
  const rest = cost - materials - equipment;
  let k = num((out.params || {}).markup, 1.19);
  if (rest > 0) {
    k = (nmck - materials * matMu - equipment) / rest;
    if (!Number.isFinite(k) || k < 1.01) k = 1.19;
  }
  k = Math.round(k * 10000) / 10000;
  out.params = Object.assign({}, out.params || {}, {
    markup: k, markup_multiplier: k, markup_chosen: 1, markup_locked: 1
  });
  out = smeta.recalcAsgardSmeta(out);
  const t = out.totals || {};
  const marginRub = Math.round((nmck - num(t.cost)) * 100) / 100;
  const marginPct = num(t.cost) > 0 ? Math.round((marginRub / num(t.cost)) * 1000) / 10 : 0;
  const vat = num((out.params || {}).vat, 0.22);
  const vatAmount = Math.round(nmck * vat * 100) / 100;
  t.price_no_vat = nmck;
  t.markup = k;
  t.margin_pct = marginPct;
  t.margin_rub = marginRub;
  t.vat_pct = Math.round(vat * 100);
  t.vat_amount = vatAmount;
  t.price_with_vat = Math.round((nmck + vatAmount) * 100) / 100;
  const incomeTax = marginRub > 0
    ? Math.round(marginRub * num((out.params || {}).income_tax, 0.25) * 100) / 100 : 0;
  t.income_tax_amount = incomeTax;
  t.net_profit = Math.round((marginRub - incomeTax) * 100) / 100;
  out.totals = t;
  for (const row of out.rows || []) {
    if (!row || row.kind !== 'rollup') continue;
    if (row.code === 'R5' || row.sumExpr === 'price_no_vat') row.sum = nmck;
    if (row.code === 'R6' || row.sumExpr === 'vat_amount') row.sum = vatAmount;
    if (row.code === 'R7' || row.sumExpr === 'price_with_vat') row.sum = t.price_with_vat;
    if (row.code === 'R8' || row.sumExpr === 'margin_rub') row.sum = marginRub;
  }
  return { out, k, marginPct, marginRub };
}

async function fix2189(c, catalog) {
  const r = await c.query(
    'SELECT id, report_json, tech_json, work_price FROM tender_rp_reviews '
    + 'WHERE tender_id=2189 ORDER BY id DESC LIMIT 1');
  const row = r.rows[0];
  let rj = typeof row.report_json === 'string' ? JSON.parse(row.report_json) : row.report_json;
  let tj = row.tech_json;
  if (typeof tj === 'string') { try { tj = JSON.parse(tj); } catch (_) { tj = {}; } }
  tj = tj || {};

  const tons = 120;
  const disposeSum = Math.round(tons * args.disposePrice);
  const before = {
    work_price: num(row.work_price),
    cost: num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).cost),
    price: num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).price_no_vat),
    materials: num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).materials),
    crew_mh: num((rj.analysis_crew || {}).man_hours)
  };

  // позиция: проставить норму/часы справочно + пометку что $ в E1
  const positions = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
  for (const p of positions) {
    if (!/утилиз.*шлам|шлам.*утилиз/i.test(String(p.name || ''))) continue;
    p.volume = tons;
    p.unit = 'т';
    p.mh = 0;
    p.man_hours = 0;
    p.norm_code = 'dispose_ecoprom_7200';
    p.method_code = 'dispose';
    p.method_name = 'Утилизация полигон/ЭКОПРОМ';
    p.note = (p.note || '') + ' Тариф ЭКОПРОМ 7200 ₽/т (1 т≈1 м³), сумма в смете E1. Часы труда = 0 (услуга подрядчика).';
    p.tech_equip = 'Самосвал / подрядчик полигона (ЭКОПРОМ 7200 ₽/т)';
  }
  rj.dv_positions = positions;

  const mhPos = positions.reduce((s, p) => s + num(p.mh != null ? p.mh : p.man_hours), 0);
  const workDays = num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).work_days)
    || num((rj.analysis_crew || {}).work_days)
    || 12.3;
  // sync analysis_crew к позициям
  const roles = (rj.analysis_crew && rj.analysis_crew.roles) || [
    { role: 'Слесарь', count: 2, role_code: 'worker', shifts_per_day: 2 },
    { role: 'Мастер / бригадир', count: 1, role_code: 'master', shifts_per_day: 2 },
    { role: 'ИТР (РП)', count: 1, role_code: 'itr', shifts_per_day: 1, shifts_locked: true }
  ];
  rj.analysis_crew = {
    roles,
    source: 'synced_positions',
    man_hours: Math.round(mhPos * 10) / 10,
    work_days: workDays,
    days_by_rp: !!(rj.analysis_crew && rj.analysis_crew.days_by_rp),
    shift_hours: num((rj.analysis_crew || {}).shift_hours, 12),
    locked_by_rp: false,
    shifts_per_day: num((rj.analysis_crew || {}).shifts_per_day, 2),
    note: 'mh синхронизирован с Σ позиций (' + Math.round(mhPos) + '); было 1400. '
      + 'Утилизация 120 т → E1, не в часах бригады.'
  };

  let mtr = Array.isArray(rj.mtr) ? rj.mtr.slice() : [];
  mtr = mtr.filter((x) => !/утилиз|экопром|полигон.*шлам|шлам.*полигон/i.test(String(x.name || '')));
  mtr.push({
    qty: tons,
    name: 'Утилизация шлама очистки (ЭКОПРОМ)',
    unit: 'т',
    price: args.disposePrice,
    source: 'purchase',
    purpose: '120 т × 7200 ₽ (price_records ЭКОПРОМ; 1 т≈1 м³). Самосвал+полигон.',
    sharePct: 1,
    added_by_rp: true
  });
  rj.mtr = mtr;

  let est = Object.assign({}, rj.asgard_smeta || {});
  est.equipment_catalog = catalog;
  est.dv_positions = positions;
  est.mtr = mtr;
  est.crew = (rj.analysis_crew.roles || []).map((role) => ({
    role: role.role,
    role_code: role.role_code || role.code,
    code: role.role_code || role.code,
    count: num(role.count, 1),
    shifts_per_day: role.shifts_per_day,
    shifts_locked: !!role.shifts_locked,
    source: 'staff'
  }));
  // сохранить текущую ступень маржи (1.7), только добавить материал
  const prevMarkup = num((est.params || {}).markup, 1.7);
  est.params = Object.assign({}, est.params || {}, {
    markup: prevMarkup,
    markup_multiplier: prevMarkup,
    markup_chosen: 1,
    markup_locked: 1
  });

  let out = smeta.recalcAsgardSmeta(est);
  setLine(out.rows, 'E1', {
    qty: 1,
    price: disposeSum,
    name: 'Утилизация шлама очистки (ЭКОПРОМ)',
    note: tons + ' т × ' + args.disposePrice + ' ₽ (ЭКОПРОМ, price_records; 1 т≈1 м³)'
  });
  // Азот-дыры не затираем, если уже есть
  const people = physicalPeople(out.crew);
  const trips = Math.max(1, num((tj.schedule || {}).trip_count, 8));
  const psh = num((out.totals || {}).person_shifts_all_a)
    || num((out.totals || {}).person_shifts)
    || people * workDays;
  if (num(findRow(out.rows, 'D2') && findRow(out.rows, 'D2').sum) <= 0) {
    setLine(out.rows, 'D2', { qty: people * 2 * trips, price: args.ticket });
  }
  if (num(findRow(out.rows, 'D1') && findRow(out.rows, 'D1').sum) <= 0) {
    setLine(out.rows, 'D1', { qty: trips, price: args.freight });
  }
  if (num(findRow(out.rows, 'B5') && findRow(out.rows, 'B5').sum) <= 0) {
    setLine(out.rows, 'B5', { qty: 1, price: Math.round(psh * args.consumable) });
  }
  stripMarkupLock(out);
  out.params.markup = prevMarkup;
  out.params.markup_multiplier = prevMarkup;
  out.params.markup_chosen = 1;
  out.params.markup_locked = 1;
  out = smeta.recalcAsgardSmeta(out);
  out = dedupeUtilEG(out);
  // lock markup again after dedupe
  out.params.markup = prevMarkup;
  out.params.markup_multiplier = prevMarkup;
  out.params.markup_chosen = 1;
  out.params.markup_locked = 1;
  out = smeta.recalcAsgardSmeta(out);

  const t = out.totals || {};
  const newPrice = num(t.price_no_vat);
  const cost = num(t.cost);
  const marginPct = cost > 0 ? Math.round(((newPrice - cost) / cost) * 1000) / 10 : 0;

  rj.asgard_smeta = out;
  rj.cost_without_vat = cost;
  rj.decision_recommend = rj.decision_recommend || 'go';
  rj.recommendation = 'Участвуем. Утилизация шлама 120 т заложена по ЭКОПРОМ 7 200 ₽/т '
    + '(=864 000 ₽ + наценка на материал). Себес '
    + Math.round(cost).toLocaleString('ru-RU')
    + ' ₽, цена '
    + Math.round(newPrice).toLocaleString('ru-RU')
    + ' ₽ без НДС (маржа ~'
    + String(marginPct).replace('.', ',')
    + ' %). Объёмы ориентир — в договоре оплата по факту взвешивания.';
  rj.summary = 'Участвуем. Очистка ёмкостей/аппаратов МНКТ + утилизация 120 т шлама (ЭКОПРОМ). '
    + 'Считать по ориентиру, закрывать по факту.';

  if (rj.analysis_snapshot && typeof rj.analysis_snapshot === 'object') {
    rj.analysis_snapshot = Object.assign({}, rj.analysis_snapshot, {
      recommendation: rj.recommendation,
      summary: rj.summary,
      asgard_smeta: out,
      cost_without_vat: cost,
      work_price: newPrice
    });
  }

  tj.mtr = mtr;
  tj.crew = out.crew;
  tj.man_hours_total = mhPos;
  tj.synced_from = 'asgard_smeta';
  tj.updated_at = new Date().toISOString();
  tj.dispose_tons = tons;
  tj.dispose_price = args.disposePrice;
  rj.tech_json = Object.assign({}, rj.tech_json || {}, {
    mtr, crew: tj.crew, man_hours_total: mhPos,
    synced_from: 'asgard_smeta', updated_at: tj.updated_at
  });

  await c.query(
    'UPDATE tender_rp_reviews SET report_json=$1::jsonb, tech_json=$2::jsonb, '
    + 'work_price=$3, work_price_ex_vat=$3, updated_at=NOW() WHERE id=$4',
    [JSON.stringify(rj), JSON.stringify(tj), newPrice, row.id]
  );

  return {
    tid: 2189,
    before,
    after: {
      cost, price: newPrice, materials: num(t.materials), equipment: num(t.equipment),
      markup: num(t.markup), margin_pct: marginPct, dispose_rub: disposeSum,
      crew_mh: rj.analysis_crew.man_hours, positions_mh: mhPos
    }
  };
}

async function fix2168(c, catalog) {
  const r = await c.query(
    'SELECT id, report_json, tech_json, work_price, is_final FROM tender_rp_reviews '
    + 'WHERE tender_id=2168 ORDER BY id DESC LIMIT 1');
  const row = r.rows[0];
  let rj = typeof row.report_json === 'string' ? JSON.parse(row.report_json) : row.report_json;
  let tj = row.tech_json;
  if (typeof tj === 'string') { try { tj = JSON.parse(tj); } catch (_) { tj = {}; } }
  tj = tj || {};

  const before = {
    work_price: num(row.work_price),
    cost: num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).cost),
    price: num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).price_no_vat),
    materials: num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).materials),
    equipment: num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).equipment),
    is_final: row.is_final
  };

  let est = Object.assign({}, rj.asgard_smeta || {});
  est.equipment_catalog = catalog;
  // утилизация остаётся в mtr + E1; G-копию гасим
  let out = smeta.recalcAsgardSmeta(est);
  // убедиться что E1 = 659*7200
  const disposeM3 = 659;
  const disposeSum = Math.round(disposeM3 * args.disposePrice);
  setLine(out.rows, 'E1', {
    qty: 1,
    price: disposeSum,
    name: 'Илосос: сбор, вывоз и утилизация эмульсии+нефтешлама',
    note: disposeM3 + ' м³ × ' + args.disposePrice + ' ₽ (ЭКОПРОМ)'
  });
  stripMarkupLock(out);
  out = smeta.recalcAsgardSmeta(out);
  out = dedupeUtilEG(out);

  const anchored = anchorNmck(out, args.nmck2168);
  out = anchored.out;
  const t = out.totals || {};
  const cost = num(t.cost);

  rj.asgard_smeta = out;
  rj.cost_without_vat = cost;
  rj.price_range_min = args.nmck2168;
  rj.price_range_max = args.nmck2168;
  rj.decision_recommend = 'go';
  rj.recommendation = 'Подаём по НМЦК '
    + args.nmck2168.toLocaleString('ru-RU')
    + ' ₽ без НДС. Себес '
    + Math.round(cost).toLocaleString('ru-RU')
    + ' ₽ → маржа к себесу '
    + String(anchored.marginPct).replace('.', ',')
    + ' % (утилизация один раз в E1, без двойного G). Шлам 80/20 насос/вручную+АВД.';
  rj.summary = 'Участвуем. Подача по НМЦК. Демонтаж 103 т, очистка ствола, утилизация шлама илососом.';

  if (rj.analysis_snapshot && typeof rj.analysis_snapshot === 'object') {
    rj.analysis_snapshot = Object.assign({}, rj.analysis_snapshot, {
      recommendation: rj.recommendation,
      summary: rj.summary,
      asgard_smeta: out,
      price_range_min: args.nmck2168,
      price_range_max: args.nmck2168,
      cost_without_vat: cost,
      work_price: args.nmck2168
    });
  }

  tj.bid_nmck = true;
  tj.markup_target = anchored.k;
  tj.synced_from = 'asgard_smeta';
  tj.updated_at = new Date().toISOString();
  rj.tech_json = Object.assign({}, rj.tech_json || {}, {
    bid_nmck: true, markup_target: anchored.k,
    synced_from: 'asgard_smeta', updated_at: tj.updated_at
  });

  await c.query(
    'UPDATE tender_rp_reviews SET report_json=$1::jsonb, tech_json=$2::jsonb, '
    + 'work_price=$3, work_price_ex_vat=$3, updated_at=NOW() WHERE id=$4',
    [JSON.stringify(rj), JSON.stringify(tj), args.nmck2168, row.id]
  );
  await c.query(
    'UPDATE tenders SET our_price_no_vat=$1, our_price_with_vat=$2, updated_at=NOW() WHERE id=2168',
    [args.nmck2168, t.price_with_vat]
  );

  return {
    tid: 2168,
    before,
    after: {
      cost, price: args.nmck2168, materials: num(t.materials), equipment: num(t.equipment),
      markup: anchored.k, margin_pct: anchored.marginPct, margin_rub: anchored.marginRub,
      price_with_vat: t.price_with_vat, note: 'disposal single-count in E1; NMCK re-anchored'
    }
  };
}

(async () => {
  const c = await pg();
  const catalog = await equipmentCatalog(c);
  const out2189 = await fix2189(c, catalog);
  const out2168 = await fix2168(c, catalog);
  await c.end();
  console.log(JSON.stringify({ ok: true, results: [out2189, out2168] }, null, 2));
})().catch((e) => { console.error('FATAL ' + e.stack); process.exit(1); });
"""


def main() -> int:
    key = None
    for loader in (
        getattr(paramiko, "Ed25519Key", None),
        getattr(paramiko, "ECDSAKey", None),
        paramiko.RSAKey,
    ):
        if loader is None:
            continue
        try:
            key = loader.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy"))
            break
        except Exception:
            continue
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect("92.242.61.184", username="root", pkey=key, timeout=25)

    payload = {
        "root": REMOTE,
        "disposePrice": DISPOSE_PRICE,
        "nmck2168": NMCK_2168,
        "ticket": TICKET,
        "freight": FREIGHT,
        "consumable": CONS_PS,
    }
    body = "const args = " + json.dumps(payload) + ";\n" + NODE
    remote = "/tmp/fix_2189_2168.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(body)
    _, out, err = ssh.exec_command(f"cd {REMOTE} && node {remote}; rm -f {remote}", timeout=180)
    o = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace")
    print(o.strip() or "(пусто)")
    if e.strip():
        print("STDERR:", e[:3000])

    verify = (
        "SELECT tender_id, work_price, "
        "(report_json->'asgard_smeta'->'totals'->>'cost')::numeric AS cost, "
        "(report_json->'asgard_smeta'->'totals'->>'price_no_vat')::numeric AS price, "
        "(report_json->'asgard_smeta'->'totals'->>'materials')::numeric AS materials, "
        "(report_json->'asgard_smeta'->'totals'->>'equipment')::numeric AS equipment, "
        "(report_json->'asgard_smeta'->'totals'->>'margin_pct')::numeric AS margin_pct, "
        "(report_json->'analysis_crew'->>'man_hours')::numeric AS crew_mh "
        "FROM tender_rp_reviews WHERE tender_id IN (2168,2189) "
        "AND id IN (SELECT MAX(id) FROM tender_rp_reviews WHERE tender_id IN (2168,2189) GROUP BY tender_id) "
        "ORDER BY tender_id;"
    )
    _, out2, _ = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -P pager=off -c {json.dumps(verify)}",
        timeout=30,
    )
    print(out2.read().decode("utf-8", "replace"))
    ssh.close()
    Path("docs-output").mkdir(exist_ok=True)
    Path("docs-output/fix-2189-2168-cost.json").write_text(o.strip(), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

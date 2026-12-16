#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""#2168: шлам 80% насос / 20% вручную+АВД + утилизация илососом.

Вводные РП 23.11.2026:
  • 80 % шлама — насосом, 10–20 м³/сут (в расчёте база 15 м³/сут);
  • 20 % — вручную + АВД (ГЭСН 46-08-101-02, 19,65 чел·ч/м³);
  • утилизация илососом — по факту CRM: ЭКОПРОМ 7 200 ₽/м³
    (сбор+транспорт+обезвреживание), объём 659 м³ (39+620).
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
import paramiko

REMOTE = "/var/www/asgard-crm"
LOCAL = Path(__file__).resolve().parents[1]

# Объёмы из ТЗ
SLUDGE_M3 = 620.0
EMULSION_M3 = 39.0
DISPOSE_M3 = SLUDGE_M3 + EMULSION_M3  # 659
DEMONT_T = 103.0

PUMP_SHARE = 0.80
MANUAL_SHARE = 0.20
PUMP_M3_PER_DAY = 15.0  # середина 10–20
PUMP_RATE = 0.13        # ГЭСН 46-08-101-01
PICKUP_RATE = 19.65     # ГЭСН 46-08-101-02
DEMONT_RATE = 25.13     # площадки ×0.7
DISPOSE_PRICE = 7200.0  # ЭКОПРОМ, price_records
ILOSO_TRIP = 12000.0    # илосос, price_records (справка; в сумму 7200 уже входит транспорт)

TICKET = 17_000
FREIGHT = 45_000
CONS_PS = 2_300
WORKERS = 8
SHIFTS = 2
SHIFT_H = 12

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

(async () => {
  const { Client } = require(path.join(args.root, 'node_modules/pg'));
  const env = {};
  for (const line of fs.readFileSync(path.join(args.root, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_0-9]+)=(.*)$/);
    if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard', password: env.DB_PASSWORD,
    database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();
  const eqRes = await c.query(
    'SELECT id, name, purchase_price, useful_life_months, salvage_value, book_value '
    + 'FROM equipment WHERE is_active IS NOT FALSE');
  const equipmentCatalog = eqRes.rows.map((e) => ({
    id: e.id, name: e.name,
    purchase_price: Number(e.purchase_price) || 0,
    useful_life_months: Number(e.useful_life_months) || 0,
    salvage_value: Number(e.salvage_value) || 0,
    book_value: Number(e.book_value) || 0
  }));

  const r = await c.query(
    'SELECT id, report_json, tech_json, work_price FROM tender_rp_reviews WHERE tender_id=2168 ORDER BY id DESC LIMIT 1');
  const row = r.rows[0];
  let rj = typeof row.report_json === 'string' ? JSON.parse(row.report_json) : row.report_json;
  let tj = row.tech_json;
  if (typeof tj === 'string') { try { tj = JSON.parse(tj); } catch (_) { tj = {}; } }
  tj = tj || {};

  const A = args; // payload: sludge, pumpShare, …
  const pumpSludge = Math.round(A.sludge * A.pumpShare * 1000) / 1000;
  const manualSludge = Math.round(A.sludge * A.manualShare * 1000) / 1000;
  const pumpVolTotal = pumpSludge + A.emulsion;
  const pumpDaysMin = Math.round(pumpVolTotal / 20 * 10) / 10;
  const pumpDaysMax = Math.round(pumpVolTotal / 10 * 10) / 10;
  const pumpDays = Math.round(pumpVolTotal / A.pumpM3Day * 1000) / 1000;

  const mhPumpSludge = Math.round(pumpSludge * A.pumpRate * 10) / 10;
  const mhManual = Math.round(manualSludge * A.pickupRate * 10) / 10;
  const mhEmulsion = Math.round(A.emulsion * A.pumpRate * 10) / 10;
  const mhDemont = Math.round(A.demontT * A.demontRate * 10) / 10;
  const mhLoad = 12; // погрузка металла, оценка
  // Перевозка на полигон своими силами УБРАНА — закрывает илосос/ЭКОПРОМ.
  const mhSum = Math.round((mhPumpSludge + mhManual + mhEmulsion + mhDemont + mhLoad) * 10) / 10;

  const hNet = Math.max(1, A.shiftH - 165 / 60) * A.shifts;
  const daysFromMh = Math.round(mhSum / (A.workers * hNet) * 1000) / 1000;
  // Календарь: не меньше срока откачки насосом (узкое место по м³/сут).
  const workDays = Math.round(Math.max(daysFromMh, pumpDays) * 1000) / 1000;
  const disposeSum = Math.round(A.disposeM3 * A.disposePrice);

  const before = {
    work_price: num(row.work_price),
    cost: num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).cost),
    price: num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).price_no_vat),
    mh: (rj.dv_positions || []).reduce((s, p) => s + num(p.mh), 0)
  };

  // ── Новые позиции ДВ ──────────────────────────────────────────────────
  rj.dv_positions = [
    {
      name: 'Демонтаж металлических конструкций лестниц, площадок, ограждений',
      volume: A.demontT, unit: 'т', mh: mhDemont,
      category_code: 'mount', method_code: 'dismount', labor_mode: 'norm',
      norm_code: 'demount_steel_platform_analog',
      norm_source: 'ГЭСН 09-03-030-01 ×0.7 = 25.13 чел·ч/т',
      norm_note: 'Площадки+лестницы в стволе шахты. Не норма пожарных лестниц 15.3.'
    },
    {
      name: 'Откачка нефтешлама насосом (80 % объёма) в ёмкости',
      volume: pumpSludge, unit: 'м3', mh: mhPumpSludge,
      category_code: 'vessels', method_code: 'pump', labor_mode: 'norm',
      norm_code: 'vessel_pump_mh_per_m3',
      norm_source: 'ГЭСН 46-08-101-01 · 0.13 чел·ч/м³',
      norm_note: 'РП 23.11.2026: 80 % шлама насосом. Производительность 10–20 м³/сут (база '
        + A.pumpM3Day + ') → календарь откачки ' + pumpDaysMin + '…' + pumpDaysMax
        + ' сут (в сроке ' + pumpDays + ' сут).'
    },
    {
      name: 'Перемещение нефтешлама вручную + АВД со складированием в контейнеры (20 %)',
      volume: manualSludge, unit: 'м3', mh: mhManual,
      category_code: 'vessels', method_code: 'pickup', labor_mode: 'norm',
      norm_code: 'vessel_pickup_mh_per_m3',
      norm_source: 'ГЭСН 46-08-101-02 · 19.65 чел·ч/м³',
      norm_note: 'РП 23.11.2026: 20 % вручную + АВД. Густые фракции с окалиной/пылью.'
    },
    {
      name: 'Откачка водомасляной эмульсии из шахты насосами в герметичные ёмкости',
      volume: A.emulsion, unit: 'м3', mh: mhEmulsion,
      category_code: 'vessels', method_code: 'pump', labor_mode: 'norm',
      norm_code: 'vessel_pump_mh_per_m3',
      norm_source: 'ГЭСН 46-08-101-01 · 0.13 чел·ч/м³'
    },
    {
      name: 'Погрузка демонтированных металлоконструкций с перевозкой на склад Заказчика (до 2 км)',
      volume: A.demontT, unit: 'т', mh: mhLoad,
      category_code: 'mount', method_code: 'dismount', labor_mode: 'hours',
      is_labor_input: true,
      norm_note: 'Оценка: 6 рейсов × 2 чел·ч. Нормами зачистки не измеряется.'
    }
  ];

  // МТР: АВД склад + илосос/утилизация как закупка услуги
  const mtr = Array.isArray(rj.mtr) ? rj.mtr.slice() : [];
  const ensureMtr = (pred, item) => {
    const i = mtr.findIndex(pred);
    if (i >= 0) mtr[i] = Object.assign({}, mtr[i], item);
    else mtr.push(item);
  };
  ensureMtr(
    (x) => /АВД|ПРЕУС|водоструй/i.test(String(x.name || '')),
    {
      name: 'АВД ПРЕУС (водоструй) для размыва густого шлама',
      qty: 1, unit: 'шт', source: 'warehouse', price: 0,
      purpose: '20 % шлама вручную+АВД', added_by_rp: true
    }
  );
  ensureMtr(
    (x) => /илосос|ЭКОПРОМ|утилиз/i.test(String(x.name || '')),
    {
      name: 'Илосос: сбор, вывоз и утилизация эмульсии+нефтешлама',
      qty: A.disposeM3, unit: 'м3', source: 'purchase', price: A.disposePrice,
      purpose: 'ЭКОПРОМ 7200 ₽/м³ (price_records). Илосос-услуга 12000 ₽ — в тарифе.',
      sharePct: 1, added_by_rp: true
    }
  );
  // Убрать старую «перевозку своими» из MTR если была нулевая
  rj.mtr = mtr;

  rj.analysis_crew = {
    source: 'rp', locked_by_rp: true, days_by_rp: true,
    note: 'Шлам 80/20 насос/вручную+АВД. Откачка ' + A.pumpM3Day + ' м³/сут → '
      + pumpDays + ' сут насосом (диапазон ' + pumpDaysMin + '…' + pumpDaysMax
      + '). Утилизация илососом ' + A.disposePrice + ' ₽/м³ × ' + A.disposeM3 + ' м³. '
      + A.workers + ' слесарей × ' + A.shifts + ' смен.',
    roles: [
      { role: 'Слесарь', role_code: 'worker', count: A.workers, shifts_per_day: A.shifts },
      { role: 'Мастер / бригадир', role_code: 'master', count: 1, shifts_per_day: A.shifts },
      { role: 'ИТР (РП)', role_code: 'itr', count: 1, shifts_locked: true, shifts_per_day: 1 }
    ],
    man_hours: mhSum, work_days: workDays,
    shift_hours: A.shiftH, shifts_per_day: A.shifts
  };
  rj.duration_days = workDays;
  rj.volume_summary = 'Демонтаж ' + A.demontT + ' т; эмульсия ' + A.emulsion
    + ' м³; нефтешлам ' + A.sludge + ' м³ (80 % насос / 20 % вручную+АВД); '
    + 'утилизация илососом ' + A.disposeM3 + ' м³.';
  rj.norm_audit = '23.11.2026 split: pump ' + pumpSludge + ' м³×0.13=' + mhPumpSludge
    + '; pickup ' + manualSludge + ' м³×19.65=' + mhManual
    + '; demont ' + mhDemont + '; dispose ' + disposeSum + ' ₽; Σ mh=' + mhSum
    + '; days=max(' + daysFromMh + ' mh, ' + pumpDays + ' pump)=' + workDays;

  let est = rj.asgard_smeta || {};
  est.crew = rj.analysis_crew.roles.map((role) => ({
    role: role.role, role_code: role.role_code, code: role.role_code,
    count: role.count, shifts_per_day: role.shifts_per_day,
    shifts_locked: !!role.shifts_locked || num(role.shifts_per_day) > 0,
    source: 'staff'
  }));
  const trips = Math.max(1, num((rj.visit_plan && rj.visit_plan.trip_count) || (est.params && est.params.trip_count), 2));
  est.params = Object.assign({}, est.params || {}, {
    man_hours: mhSum, work_days: workDays, shift_hours: A.shiftH,
    shifts_per_day: A.shifts, workers_per_shift: A.workers, trip_count: trips
  });
  delete est.params.markup_locked;
  delete est.params.markup_chosen;
  delete est.params.markup;
  delete est.params.markup_multiplier;
  est.equipment_catalog = equipmentCatalog;
  est.dv_positions = rj.dv_positions;
  est.mtr = mtr;

  let out = smeta.recalcAsgardSmeta(est);

  // E1 — утилизация илососом (если движок не подтянул из mtr в E/G)
  setLine(out.rows, 'E1', {
    qty: 1,
    price: disposeSum,
    name: 'Илосос: сбор, вывоз и утилизация эмульсии+нефтешлама',
    note: A.disposeM3 + ' м³ × ' + A.disposePrice + ' ₽ (ЭКОПРОМ, price_records). '
      + 'Илосос-услуга 12000 ₽/выезд учтена в тарифе обезвреживания.'
  });

  const people = physicalPeople(out.crew);
  const psh = num((out.totals || {}).person_shifts_all_a)
    || num((out.totals || {}).person_shifts)
    || people * workDays;
  setLine(out.rows, 'D2', {
    qty: people * 2 * trips, price: A.ticket,
    note: people + '×2×' + trips + '×' + A.ticket
  });
  setLine(out.rows, 'D1', { qty: trips, price: A.freight, note: 'доставка оборудования' });
  setLine(out.rows, 'B5', {
    qty: 1, price: Math.round(psh * A.consumable),
    note: Math.round(psh) + '×' + A.consumable
  });

  delete out.params.markup_locked;
  delete out.params.markup_chosen;
  delete out.params.markup;
  delete out.params.markup_multiplier;
  out = smeta.recalcAsgardSmeta(out);
  delete out.params.markup_locked;
  delete out.params.markup_chosen;

  // Если G уже содержит ту же утилизацию из mtr — не двоить: проверить sum E+G
  // (recalc мог создать G-строку из mtr purchase). При двойном учёте обнуляем G-копию.
  const utilName = /илосос|утилиз|экопром/i;
  let eSum = 0, gUtil = 0;
  for (const row of out.rows || []) {
    if (row.kind !== 'line') continue;
    const n = String(row.name || '');
    if (row.section === 'E' && utilName.test(n)) eSum += num(row.sum);
    if (row.section === 'G' && utilName.test(n)) gUtil += num(row.sum);
  }
  if (eSum > 0 && gUtil > 0) {
    for (const row of out.rows || []) {
      if (row.kind === 'line' && row.section === 'G' && utilName.test(String(row.name || ''))) {
        row.price = 0; row.sum = 0; row.override = true;
        row.note = (row.note || '') + ' (сумма в E1, без двойного учёта)';
      }
    }
    delete out.params.markup;
    delete out.params.markup_multiplier;
    delete out.params.markup_locked;
    delete out.params.markup_chosen;
    out = smeta.recalcAsgardSmeta(out);
    delete out.params.markup_locked;
    delete out.params.markup_chosen;
  }

  const t = out.totals || {};
  const newPrice = num(t.price_no_vat);
  rj.asgard_smeta = out;
  rj.cost_without_vat = num(t.cost);

  tj.crew = out.crew;
  tj.man_hours_total = mhSum;
  tj.schedule = Object.assign({}, tj.schedule || {}, {
    work_days: workDays, trip_count: trips, shift_hours: A.shiftH, shift_mode: String(A.shifts),
    pump_m3_per_day: A.pumpM3Day, pump_days: pumpDays,
    pump_days_range: [pumpDaysMin, pumpDaysMax]
  });
  tj.mtr = mtr;
  tj.synced_from = 'asgard_smeta';
  tj.updated_at = new Date().toISOString();
  rj.tech_json = Object.assign({}, rj.tech_json || {}, {
    crew: tj.crew, man_hours_total: mhSum, schedule: tj.schedule, mtr,
    synced_from: 'asgard_smeta', updated_at: tj.updated_at
  });

  await c.query(
    'UPDATE tender_rp_reviews SET report_json=$1::jsonb, tech_json=$2::jsonb, '
    + 'work_price=$3, work_price_ex_vat=$3, updated_at=NOW() WHERE id=$4',
    [JSON.stringify(rj), JSON.stringify(tj), newPrice, row.id]
  );
  await c.end();

  console.log(JSON.stringify({
    split: {
      pump_sludge_m3: pumpSludge, manual_sludge_m3: manualSludge,
      emulsion_m3: A.emulsion, dispose_m3: A.disposeM3,
      pump_m3_per_day: A.pumpM3Day,
      pump_days: pumpDays, pump_days_range: [pumpDaysMin, pumpDaysMax],
      dispose_rub: disposeSum, dispose_price: A.disposePrice
    },
    labor: {
      mh_pump_sludge: mhPumpSludge, mh_manual: mhManual, mh_emulsion: mhEmulsion,
      mh_demont: mhDemont, mh_load: mhLoad, mh_sum: mhSum,
      days_from_mh: daysFromMh, work_days: workDays, workers: A.workers
    },
    before,
    after: {
      cost: num(t.cost), price: newPrice, markup: num(t.markup),
      margin_pct: num(t.margin_pct), fot: num(t.fot), materials: num(t.materials),
      nmck: 32459105,
      price_vs_nmck_pct: Math.round(newPrice / 32459105 * 1000) / 10,
      cost_vs_nmck_pct: Math.round(num(t.cost) / 32459105 * 1000) / 10
    }
  }, null, 2));
})().catch((e) => { console.error('FATAL ' + e.stack); process.exit(1); });
"""


def main() -> int:
    key = None
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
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
        "sludge": SLUDGE_M3,
        "emulsion": EMULSION_M3,
        "disposeM3": DISPOSE_M3,
        "demontT": DEMONT_T,
        "pumpShare": PUMP_SHARE,
        "manualShare": MANUAL_SHARE,
        "pumpM3Day": PUMP_M3_PER_DAY,
        "pumpRate": PUMP_RATE,
        "pickupRate": PICKUP_RATE,
        "demontRate": DEMONT_RATE,
        "disposePrice": DISPOSE_PRICE,
        "ticket": TICKET,
        "freight": FREIGHT,
        "consumable": CONS_PS,
        "workers": WORKERS,
        "shifts": SHIFTS,
        "shiftH": SHIFT_H,
    }
    body = NODE
    for k, v in payload.items():
        body = body.replace(f"args.{k}" if k != "root" else "args.root", json.dumps(v))
    # also replace args.XXX used as A.xxx via args object — inject args= literal
    body = "const args = " + json.dumps(payload, ensure_ascii=False) + ";\n" + body.replace(
        "process.chdir(args.root);", "process.chdir(args.root);"
    )
    # Fix double-replace mess: rewrite cleanly
    body = NODE
    inject = "const args = " + json.dumps(payload, ensure_ascii=False) + ";\n"
    # NODE uses args.root, args.sludge via args object fields matching payload keys
    # Map A = args in script - already uses args.XXX through const A = args
    # But NODE references args.root at top - good if we prepend const args = {...}

    # Replace args.root etc won't work for nested - prepend args literal and keep NODE as-is
    # NODE has: process.chdir(args.root) and const A = args - need payload keys as used:
    # A.sludge, A.pumpShare, A.manualShare, A.pumpM3Day, A.pumpRate, A.pickupRate,
    # A.demontT, A.demontRate, A.emulsion, A.disposeM3, A.disposePrice,
    # A.workers, A.shifts, A.shiftH, A.ticket, A.freight, A.consumable

    remote_js = inject + NODE
    remote = "/tmp/fix_2168_split.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(remote_js)
    _, out, err = ssh.exec_command(f"cd {REMOTE} && node {remote}; rm -f {remote}", timeout=300)
    o = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace")
    print(o.strip() or "(пусто)")
    if e.strip():
        print("STDERR:", e[:2500])
    Path("docs-output").mkdir(exist_ok=True)
    Path("docs-output/fix-2168-split.json").write_text(o.strip(), encoding="utf-8")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

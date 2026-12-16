#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""#2168: починить часы (шлам 101-02 + демонтаж площадок) и синхрон analysis_crew.

Корневые находки 23.11.2026:
  1. analysis_crew.man_hours=7457 — устаревший снимок ДО V508; смета брала
     Σ mh из dv_positions (1740). Перенос в просчёт не «терял» часы, но
     карточка анализа врала.
  2. «Откачка нефтешлама … со складированием в контейнеры» = ГЭСН 46-08-101-02
     (19,65 чел·ч/м³), а стоял pump 0,13 → 80 ч вместо 12 183.
  3. Демонтаж «лестниц, площадок, ограждений» считали по ГЭСНр 59-01-003-03
     (пожарные лестницы, 15,3). Для площадок есть аналог 09-03-030-01×0,7=25,13.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
import paramiko

REMOTE = "/var/www/asgard-crm"
LOCAL = Path(__file__).resolve().parents[1]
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
  let rj = row.report_json;
  if (typeof rj === 'string') rj = JSON.parse(rj);
  let tj = row.tech_json;
  if (typeof tj === 'string') { try { tj = JSON.parse(tj); } catch (_) { tj = {}; } }
  tj = tj || {};

  const before = {
    work_price: num(row.work_price),
    cost: num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).cost),
    price: num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).price_no_vat),
    mh_positions: (rj.dv_positions || []).reduce((s, p) => s + num(p.mh), 0),
    ac_mh: num(rj.analysis_crew && rj.analysis_crew.man_hours),
    ac_days: num(rj.analysis_crew && rj.analysis_crew.work_days)
  };

  const pos = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
  const changes = [];

  for (const p of pos) {
    const name = String(p.name || '');
    // ── Шлам → pickup 19.65 ────────────────────────────────────────────
    if (/шлам/i.test(name) && /складирован|контейнер/i.test(name)) {
      const vol = num(p.volume);
      const mh = Math.round(vol * 19.65 * 10) / 10;
      changes.push({
        what: 'sludge_pickup',
        name: name.slice(0, 80),
        was: { mh: p.mh, method: p.method_code, norm: p.norm_code },
        now: { mh, method: 'pickup', norm: 'vessel_pickup_mh_per_m3', rate: 19.65 }
      });
      p.mh = mh;
      p.mh_was = num(p.mh_was) || num(before.mh_positions) ? p.mh : undefined;
      p.method_code = 'pickup';
      p.method_name = 'Ручной вынос / складирование';
      p.category_code = 'vessels';
      p.norm_code = 'vessel_pickup_mh_per_m3';
      p.norm_source = 'ГЭСН 46-08-101-02 · 19.65 чел·ч/м³ (ФСНБ-2022) — перемещение нефтешлама со складированием в контейнеры';
      p.norm_basis = 'gesn';
      p.labor_mode = 'norm';
      p.norm_note = 'Исправлено 23.11.2026: стояла откачка 0.13 (ГЭСН 46-08-101-01). Название позиции совпадает с 101-02 «…нефтешлама со складированием в контейнеры». '
        + vol + ' м³ × 19.65 = ' + mh + ' чел·ч. Было ' + (changes[changes.length - 1].was.mh) + '.';
      continue;
    }
    // ── Демонтаж лестниц+площадок → 25.13 ──────────────────────────────
    // «площадок» (род.п.) не матчит /площадк/ — корень «площад».
    if (/демонтаж/i.test(name) && /площад/i.test(name)) {
      const vol = num(p.volume);
      const mh = Math.round(vol * 25.13 * 10) / 10;
      changes.push({
        what: 'demount_platform',
        name: name.slice(0, 80),
        was: { mh: p.mh, norm: p.norm_code },
        now: { mh, norm: 'demount_steel_platform_analog', rate: 25.13 }
      });
      p.mh = mh;
      p.norm_code = 'demount_steel_platform_analog';
      p.norm_source = 'ГЭСН 09-03-030-01 ×0.7 = 25.13 чел·ч/т (площадки с настилом; не пожарные лестницы 15.3)';
      p.norm_basis = 'gesn';
      p.labor_mode = 'norm';
      p.method_code = 'dismount';
      p.category_code = 'mount';
      p.norm_note = 'Исправлено 23.11.2026: ГЭСНр 59-01-003-03 — только пожарные лестницы (15.3). В объёме лестницы+площадки+ограждения в стволе шахты → аналог площадок 25.13. '
        + vol + ' т × 25.13 = ' + mh + ' чел·ч. Было ' + changes[changes.length - 1].was.mh + '.';
    }
  }

  const mhSum = Math.round(pos.reduce((s, p) => s + num(p.mh), 0) * 10) / 10;
  rj.dv_positions = pos;

  // Бригада: при ~15 тыс. чел·ч 4 слесаря дают ~200 сут — нереально.
  // Держим календарь ~ как старый анализ (~100 сут): 8 слесарей × 2 смены.
  const workers = 8;
  const shifts = 2;
  const shiftHours = 12;
  const hNet = Math.max(1, shiftHours - 165 / 60) * shifts; // 9.25×2
  const workDays = Math.round(mhSum / (workers * hNet) * 1000) / 1000;

  rj.analysis_crew = {
    source: 'rp',
    locked_by_rp: true,
    days_by_rp: true,
    note: 'Пересчёт 23.11.2026: шлам по ГЭСН 46-08-101-02 (19.65), демонтаж площадок 25.13. '
      + workers + ' слесарей × ' + shifts + ' смен — чтобы срок ~' + Math.round(workDays)
      + ' сут (раньше analysis_crew врал 7457/96 при позициях 1740).',
    roles: [
      { role: 'Слесарь', role_code: 'worker', count: workers, shifts_per_day: shifts },
      { role: 'Мастер / бригадир', role_code: 'master', count: 1, shifts_per_day: shifts },
      { role: 'ИТР (РП)', role_code: 'itr', count: 1, shifts_locked: true, shifts_per_day: 1 }
    ],
    man_hours: mhSum,
    work_days: workDays,
    shift_hours: shiftHours,
    shifts_per_day: shifts
  };
  rj.duration_days = workDays;
  rj.norm_audit = 'audit 23.11.2026: шлам 80.6→'
    + (pos.find((p) => /шлам/i.test(String(p.name)) && /контейнер|складирован/i.test(String(p.name))) || {}).mh
    + ' (ГЭСН 46-08-101-02); демонтаж площадок 1576→'
    + (pos.find((p) => /демонтаж/i.test(String(p.name))) || {}).mh
    + ' (25.13); analysis_crew синхронизирован с Σ mh позиций';

  // Смета
  let est = rj.asgard_smeta || {};
  est.crew = rj.analysis_crew.roles.map((role) => ({
    role: role.role, role_code: role.role_code, code: role.role_code,
    count: role.count,
    shifts_per_day: role.shifts_per_day,
    shifts_locked: role.shifts_locked === true || num(role.shifts_per_day) > 0,
    source: 'staff'
  }));
  est.params = Object.assign({}, est.params || {}, {
    man_hours: mhSum,
    work_days: workDays,
    shift_hours: shiftHours,
    shifts_per_day: shifts,
    workers_per_shift: workers,
    trip_count: Math.max(1, num((rj.visit_plan && rj.visit_plan.trip_count) || (est.params && est.params.trip_count), 2))
  });
  delete est.params.markup_locked;
  delete est.params.markup_chosen;
  delete est.params.markup;
  delete est.params.markup_multiplier;
  est.equipment_catalog = equipmentCatalog;
  est.dv_positions = pos;

  let out = smeta.recalcAsgardSmeta(est);
  const trips = Math.max(1, num(out.params.trip_count, 2));
  const people = physicalPeople(out.crew);
  const psh = num((out.totals || {}).person_shifts_all_a) || num((out.totals || {}).person_shifts) || people * workDays;

  setLine(out.rows, 'D2', {
    qty: people * 2 * trips, price: args.ticket,
    note: 'Азот-калибровка: ' + people + '×2×' + trips + '×' + args.ticket
  });
  setLine(out.rows, 'D1', { qty: trips, price: args.freight, note: 'Азот-калибровка' });
  setLine(out.rows, 'B5', {
    qty: 1, price: Math.round(psh * args.consumable),
    note: 'Азот-калибровка: ' + Math.round(psh) + '×' + args.consumable
  });
  delete out.params.markup_locked;
  delete out.params.markup_chosen;
  delete out.params.markup;
  delete out.params.markup_multiplier;
  out = smeta.recalcAsgardSmeta(out);
  delete out.params.markup_locked;
  delete out.params.markup_chosen;

  const t = out.totals || {};
  const newPrice = num(t.price_no_vat);
  rj.asgard_smeta = out;
  rj.cost_without_vat = num(t.cost);

  tj.crew = out.crew;
  tj.man_hours_total = mhSum;
  tj.schedule = Object.assign({}, tj.schedule || {}, {
    work_days: workDays, trip_count: trips, shift_hours: shiftHours, shift_mode: String(shifts)
  });
  tj.synced_from = 'asgard_smeta';
  tj.updated_at = new Date().toISOString();
  if (rj.tech_json) {
    rj.tech_json = Object.assign({}, rj.tech_json, {
      crew: tj.crew, man_hours_total: mhSum, schedule: tj.schedule,
      synced_from: 'asgard_smeta', updated_at: tj.updated_at
    });
  }

  await c.query(
    'UPDATE tender_rp_reviews SET report_json=$1::jsonb, tech_json=$2::jsonb, '
    + 'work_price=$3, work_price_ex_vat=$3, updated_at=NOW() WHERE id=$4',
    [JSON.stringify(rj), JSON.stringify(tj), newPrice, row.id]
  );
  await c.end();

  console.log(JSON.stringify({
    before,
    changes,
    after: {
      mh_sum: mhSum,
      work_days: workDays,
      workers,
      cost: num(t.cost),
      price: newPrice,
      markup: num(t.markup),
      margin_pct: num(t.margin_pct),
      fot: num(t.fot),
      nmck: 32459105,
      price_vs_nmck_pct: Math.round(newPrice / 32459105 * 1000) / 10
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

    # upload classify + smeta
    with ssh.open_sftp() as sftp:
        for rel in [
            "src/services/dv-classify.js",
            "src/services/asgard-smeta.js",
            "public/assets/js/asgard_smeta.js",
        ]:
            sftp.put(str(LOCAL / rel), f"{REMOTE}/{rel}")
            print("uploaded", rel)

    body = (
        NODE.replace("args.root", json.dumps(REMOTE))
        .replace("args.ticket", json.dumps(TICKET))
        .replace("args.freight", json.dumps(FREIGHT))
        .replace("args.consumable", json.dumps(CONS_PS))
    )
    remote = "/tmp/fix_2168.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(body)
    _, out, err = ssh.exec_command(f"cd {REMOTE} && node {remote}; rm -f {remote}", timeout=300)
    o = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace")
    print(o.strip() or "(пусто)")
    if e.strip():
        print("STDERR:", e[:2000])
    ssh.close()
    Path("docs-output").mkdir(exist_ok=True)
    Path("docs-output/fix-2168-hours.json").write_text(o.strip(), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

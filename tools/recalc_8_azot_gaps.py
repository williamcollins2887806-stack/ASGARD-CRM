#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Пересчёт 8 тендеров: дыры Азота → все карточки + новая шкала маржи.

Калибровка по факту работы №11 (901Г) × объём × инфляция 15 %:

  D2 проезд    — у всех был 0. Факт авиа ≈ 14 800 ₽ → ×1.15 = 17 000 ₽/билет.
                 qty = физ.люди × 2 (туда-обратно) × trip_count.
  D1 доставка  — у всех 0. Факт freight ≈ 90 тыс. → 45 000 ₽/заезд.
  B5 расходники — у всех 0. Факт (материалы − СИЗ) / чел·смен ×1.15 ≈ 2 300 ₽.
  E1 абразив   — точечно: купершлак и пр. из МТР с ценой, не попавшие в G.
  Труд         — на Азоте сходится, часы НЕ трогаем.
  Маржа        — до 5 млн 100 %, 5–10 млн 70 %, 10–30 млн 50 %, >30 млн 35 %.

Просчёты не закрываются. work_price = price_no_vat (D-173).
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

import paramiko

REMOTE = "/var/www/asgard-crm"
LOCAL_ROOT = Path(__file__).resolve().parents[1]
IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]

# Константы из сверки Азот (см. tools/compare_azot_labor_inflate.py)
TICKET_RUB = 17_000          # авиа факт × 1.15
FREIGHT_PER_TRIP = 45_000    # доставка оборудования за заезд
CONSUMABLE_PER_SHIFT = 2_300 # расходники ₽/чел·смен (все роли A)

NODE_SCRIPT = r"""
const path = require('path');
const fs = require('fs');
process.chdir(args.root);
const smeta = require(path.join(args.root, 'src/services/asgard-smeta.js'));

const TICKET = args.ticket;
const FREIGHT = args.freight;
const CONS_PS = args.consumable_per_shift;

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (d == null ? 0 : d);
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

function mtrAbrasiveChem(mtr, rows) {
  // Только абразив/реагенты — общий расходник уже в B5.
  // Не дублируем строки, которые уже лежат в секции G.
  const gNames = (rows || [])
    .filter((r) => r && r.kind === 'line' && r.section === 'G')
    .map((r) => String(r.name || '').toLowerCase());
  let s = 0;
  const items = [];
  for (const m of mtr || []) {
    const src = String(m.source || m.kind || 'purchase').toLowerCase();
    if (src === 'warehouse' || src === 'customer' || src === 'rent') continue;
    const price = num(m.price != null ? m.price : m.unit_price);
    const qty = num(m.qty != null ? m.qty : m.quantity, 1);
    if (price <= 0 || qty <= 0) continue;
    const name = String(m.name || '');
    if (!/купершлак|абразив|реагент|хим(ическ|ия|ии)?|кислот|щелоч/i.test(name)) continue;
    const low = name.toLowerCase();
    if (gNames.some((g) => g && (g.includes(low.slice(0, 24)) || low.includes(g.slice(0, 24))))) continue;
    s += price * qty;
    items.push({ name, price, qty, sum: price * qty });
  }
  return { sum: Math.round(s * 100) / 100, items };
}

(async () => {
  const { Client } = require(path.join(args.root, 'node_modules/pg'));
  const env = {};
  for (const line of fs.readFileSync(path.join(args.root, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_0-9]+)=(.*)$/);
    if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1',
    port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard',
    password: env.DB_PASSWORD,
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

  const out = [];
  for (const tid of args.ids) {
    const r = await c.query(
      'SELECT id, report_json, tech_json, work_price, work_price_ex_vat FROM tender_rp_reviews WHERE tender_id=$1 ORDER BY id DESC LIMIT 1',
      [tid]);
    if (!r.rows.length) { out.push({ tid, err: 'нет карточки' }); continue; }
    const row = r.rows[0];
    let rj = row.report_json;
    if (typeof rj === 'string') { try { rj = JSON.parse(rj); } catch (_) { rj = {}; } }
    rj = rj || {};
    let tj = row.tech_json;
    if (typeof tj === 'string') { try { tj = JSON.parse(tj); } catch (_) { tj = {}; } }
    tj = tj || {};

    const est = rj.asgard_smeta;
    if (!est || !Array.isArray(est.rows) || !est.rows.length) {
      out.push({ tid, err: 'нет сметы' }); continue;
    }

    const before = {
      cost: num((est.totals || {}).cost),
      price: num((est.totals || {}).price_no_vat),
      fot: num((est.totals || {}).fot),
      travel: num((est.totals || {}).travel),
      materials: num((est.totals || {}).materials),
      markup: num((est.totals || {}).markup),
      work_price: num(row.work_price)
    };

    // ── Состав из analysis_crew (как в recalc_smeta_prod) ────────────────
    const ac = rj.analysis_crew;
    if (ac && Array.isArray(ac.roles) && ac.roles.length) {
      est.crew = ac.roles.map((role) => ({
        role: role.role,
        role_code: role.role_code,
        code: role.role_code,
        count: num(role.count),
        shifts_per_day: role.shifts_per_day != null ? num(role.shifts_per_day) : null,
        shifts_locked: role.shifts_locked === true || num(role.shifts_per_day) > 0,
        source: 'staff'
      })).filter((x) => x.count > 0);
      est.params = Object.assign({}, est.params || {});
      if (num(ac.shift_hours) > 0) est.params.shift_hours = num(ac.shift_hours);
      if (num(ac.shifts_per_day) > 0) est.params.shifts_per_day = num(ac.shifts_per_day);
      if (num(ac.work_days) > 0 && ac.days_by_rp) est.params.work_days = num(ac.work_days);
    }

    const posList = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
    const mhSum = posList.reduce((s, p) => s + (num(p && p.mh) > 0 ? num(p.mh) : 0), 0);
    if (mhSum > 0) {
      est.params = Object.assign({}, est.params || {}, { man_hours: Math.round(mhSum) });
    }

    // trip_count
    const trips = Math.max(1, num(
      (rj.visit_plan && rj.visit_plan.trip_count)
      || (est.params && est.params.trip_count)
      || (est.schedule && est.schedule.trip_count),
      1
    ));
    est.params = Object.assign({}, est.params || {}, { trip_count: trips });

    // Снять старый замок наценки — применится новая шкала.
    delete est.params.markup_locked;
    delete est.params.markup_chosen;
    delete est.params.markup;
    delete est.params.markup_multiplier;

    est.equipment_catalog = equipmentCatalog;

    // ── Проход 1: базовый пересчёт (ФОТ/C/срок) ─────────────────────────
    let recomputed = smeta.recalcAsgardSmeta(est);

    const people = physicalPeople(recomputed.crew);
    const personShifts = num((recomputed.totals || {}).person_shifts_all_a)
      || num((recomputed.totals || {}).person_shifts)
      || people * num((recomputed.params || {}).work_days, 1);

    // ── D2 проезд ───────────────────────────────────────────────────────
    const d2qty = people * 2 * trips;
    setLine(recomputed.rows, 'D2', {
      qty: d2qty,
      price: TICKET,
      note: 'Азот-калибровка: ' + people + ' чел × 2 × ' + trips + ' заезд(а) × ' + TICKET + ' ₽ (авиа факт×1.15)'
    });

    // ── D1 доставка оборудования ────────────────────────────────────────
    setLine(recomputed.rows, 'D1', {
      qty: trips,
      price: FREIGHT,
      note: 'Азот-калибровка: ' + FREIGHT + ' ₽/заезд × ' + trips
    });

    // ── B5 расходники ───────────────────────────────────────────────────
    const b5sum = Math.round(personShifts * CONS_PS);
    setLine(recomputed.rows, 'B5', {
      qty: 1,
      price: b5sum,
      note: 'Азот-калибровка: ' + Math.round(personShifts) + ' чел·смен × ' + CONS_PS + ' ₽'
    });

    // ── E1 абразив/реагенты из МТР (не дублируем G; прочее — в B5) ──────
    const mtrBag = mtrAbrasiveChem(rj.mtr || recomputed.mtr || [], recomputed.rows);
    let e1 = mtrBag.sum;
    if (e1 > 0) {
      setLine(recomputed.rows, 'E1', {
        qty: 1,
        price: e1,
        note: 'Абразив/реагент из МТР: ' + mtrBag.items.map((i) => i.name).slice(0, 4).join('; ')
      });
    }

    // Снять markup с прохода 1: иначе ×2.0 от себеса <5 млн залипает
    // как «явный» и не даёт ступени 70 % после роста себеса (баг на #2172).
    delete recomputed.params.markup_locked;
    delete recomputed.params.markup_chosen;
    delete recomputed.params.markup;
    delete recomputed.params.markup_multiplier;

    // ── Проход 2: с заполненными D/B/E ───────────────────────────────────
    recomputed = smeta.recalcAsgardSmeta(recomputed);

    // Ступень без замка — при следующей правке себеса пересчитается сама.
    delete recomputed.params.markup_locked;
    delete recomputed.params.markup_chosen;

    const t = recomputed.totals || {};
    const newPrice = num(t.price_no_vat);

    // sync tech_json
    tj.crew = recomputed.crew;
    tj.man_hours_total = num(t.man_hours);
    tj.schedule = Object.assign({}, tj.schedule || {}, {
      work_days: num((recomputed.params || {}).work_days),
      trip_count: trips,
      shift_hours: num((recomputed.params || {}).shift_hours, 12),
      shift_mode: String(num((recomputed.params || {}).shifts_per_day, 2))
    });
    tj.synced_from = 'asgard_smeta';
    tj.updated_at = new Date().toISOString();

    rj.asgard_smeta = recomputed;
    if (rj.tech_json && typeof rj.tech_json === 'object') {
      rj.tech_json = Object.assign({}, rj.tech_json, {
        crew: tj.crew,
        man_hours_total: tj.man_hours_total,
        schedule: tj.schedule,
        synced_from: 'asgard_smeta',
        updated_at: tj.updated_at
      });
    }
    rj.cost_without_vat = num(t.cost);
    rj.duration_days = num((recomputed.params || {}).work_days);

    await c.query(
      'UPDATE tender_rp_reviews SET report_json=$1::jsonb, tech_json=$2::jsonb, '
      + 'work_price=$3, work_price_ex_vat=$3, updated_at=NOW() WHERE id=$4',
      [JSON.stringify(rj), JSON.stringify(tj), newPrice, row.id]
    );

    out.push({
      tid,
      people,
      trips,
      d2: d2qty * TICKET,
      d1: trips * FREIGHT,
      b5: b5sum,
      e1,
      e1_items: mtrBag.items.slice(0, 5),
      person_shifts: Math.round(personShifts * 10) / 10,
      before,
      after: {
        cost: num(t.cost),
        price: num(t.price_no_vat),
        fot: num(t.fot),
        travel: num(t.travel),
        materials: num(t.materials),
        markup: num(t.markup),
        margin_pct: num(t.margin_pct),
        man_hours: num(t.man_hours),
        work_days: num(t.work_days)
      },
      changes: [
        'D2 проезд ' + (d2qty * TICKET),
        'D1 доставка ' + (trips * FREIGHT),
        'B5 расходники ' + b5sum,
        e1 > 0 ? ('E1 МТР ' + e1) : null,
        'маржа ступень ×' + num(t.markup)
      ].filter(Boolean)
    });
  }
  await c.end();
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error('FATAL ' + e.stack); process.exit(1); });
"""


def ssh_connect():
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
    ssh.connect("92.242.61.184", username="root", pkey=key, timeout=25, banner_timeout=25, auth_timeout=25)
    return ssh


def upload_smeta_engine(ssh) -> None:
    """Залить обновлённый движок сметы (шкала маржи) на прод."""
    files = [
        "src/services/asgard-smeta.js",
        "public/assets/js/asgard_smeta.js",
        "public/assets/js/rp_calc_modal.js",
    ]
    with ssh.open_sftp() as sftp:
        for rel in files:
            local = LOCAL_ROOT / rel
            remote = f"{REMOTE}/{rel}"
            sftp.put(str(local), remote)
            print(f"  uploaded {rel}")


def main() -> int:
    ids = [int(x) for x in (sys.argv[1:] or IDS)]
    print("1) upload smeta engine…")
    ssh = ssh_connect()
    upload_smeta_engine(ssh)

    print("2) recalc 8 tenders…")
    payload = {
        "root": REMOTE,
        "ids": ids,
        "ticket": TICKET_RUB,
        "freight": FREIGHT_PER_TRIP,
        "consumable_per_shift": CONSUMABLE_PER_SHIFT,
    }
    # Подставляем args.* литералами
    body = NODE_SCRIPT
    body = body.replace("args.root", json.dumps(payload["root"]))
    body = body.replace("args.ids", json.dumps(payload["ids"]))
    body = body.replace("args.ticket", json.dumps(payload["ticket"]))
    body = body.replace("args.freight", json.dumps(payload["freight"]))
    body = body.replace("args.consumable_per_shift", json.dumps(payload["consumable_per_shift"]))

    remote_js = "/tmp/recalc_8_azot_gaps.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote_js, "w") as f:
            f.write(body)

    _, out, err = ssh.exec_command(f"cd {REMOTE} && node {remote_js}; rm -f {remote_js}", timeout=600)
    o = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace")
    print(o.strip() or "(пусто)")
    if e.strip():
        print("\nSTDERR:", e[:2000])

    # Сохраним отчёт локально
    report_path = LOCAL_ROOT / "docs-output" / "tenders8-azot-gaps-recalc.json"
    report_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        data = json.loads(o.strip())
        report_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"\n3) report → {report_path}")
        print_table(data)
    except json.JSONDecodeError:
        print("JSON не разобран — смотри вывод выше")

    ssh.close()
    return 0


def print_table(rows: list) -> None:
    print()
    print(f"{'ID':>6} {'себес старая':>14} {'себес новая':>14} {'цена старая':>14} {'цена новая':>14} {'маржа':>6}  что")
    print("-" * 110)
    for r in rows:
        if r.get("err"):
            print(f"{r['tid']:>6} ERR {r['err']}")
            continue
        b, a = r["before"], r["after"]
        ch = "; ".join(r.get("changes") or [])[:60]
        print(
            f"{r['tid']:>6} {b['cost']:>14,.0f} {a['cost']:>14,.0f} "
            f"{b['price']:>14,.0f} {a['price']:>14,.0f} "
            f"{a.get('margin_pct', 0):>5.0f}%  {ch}"
        )


if __name__ == "__main__":
    raise SystemExit(main())

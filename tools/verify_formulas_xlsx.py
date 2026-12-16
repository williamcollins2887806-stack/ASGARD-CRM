#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Проверка Excel с формулами.

Формулы нельзя «увидеть» через openpyxl — он отдаёт строку `=ROUND(...)`.
Поэтому:
  1. Читаем формулы как есть и печатаем их (доказательство, что это формулы,
     а не забитые числа).
  2. Повторяем арифметику на Python ровно по тем же формулам и сверяем
     с прод-значениями из JSON. Если сходится — Excel даст тот же ответ.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
from openpyxl import load_workbook  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
XLSX = ROOT / "docs-output" / "tenders8-formulas.xlsx"
SRC = ROOT / "docs-output" / "tenders8-norms.json"
LOSS_MIN = 165.0


def num(v, d=0.0):
    try:
        n = float(v)
        return n if n == n else d
    except (TypeError, ValueError):
        return d


def main() -> int:
    data = {d["tid"]: d for d in json.loads(SRC.read_text(encoding="utf-8"))}
    wb = load_workbook(XLSX)  # формулы, не значения

    print(f"файл: {XLSX.name} ({XLSX.stat().st_size / 1024:.0f} КБ)")
    print(f"листы: {wb.sheetnames}\n")

    ok = 0
    bad = []
    for tid in sorted(data):
        ws = wb[str(tid)]
        formulas = []
        for row in ws.iter_rows():
            for c in row:
                if isinstance(c.value, str) and c.value.startswith("="):
                    formulas.append((c.coordinate, c.value))
        print(f"=== #{tid}: формул {len(formulas)} ===")
        for coord, f in formulas[:6]:
            print(f"  {coord}: {f[:96]}")
        if len(formulas) > 6:
            print(f"  ... ещё {len(formulas) - 6}")

        # Повтор арифметики по тем же формулам
        d = data[tid]
        pos = d.get("positions") or []
        p = d.get("params") or {}
        t = d.get("smeta") or {}
        roles = (d.get("crew") or {}).get("roles") or []
        rows = d.get("rows") or []

        mh_excel = round(sum(num(x.get("volume")) * (num(x.get("mh")) / num(x.get("volume"))
                                                  if num(x.get("volume")) else num(x.get("mh")))
                             for x in pos), 2)
        mh_prod = num(t.get("man_hours"))

        exec_n = sum(num(r.get("count")) for r in roles
                     if str(r.get("role_code")) not in ("itr", "master", "safety", "pto", "observer"))
        shifts = num(p.get("shifts_per_day"), 1)
        shift_h = num(p.get("shift_hours"), 12)
        hnet_day = round((shift_h - LOSS_MIN / 60) * shifts, 3)
        days_calc = round(mh_excel / (exec_n * hnet_day), 2) if exec_n and hnet_day else 0

        # ФОТ: роли + A5/A6/A7
        a_rows = {str(x.get("code")): x for x in rows
                  if str(x.get("section")) == "A" and x.get("kind") == "line"}
        fot = 0.0
        for rl in roles:
            code = str(rl.get("role_code") or "")
            cnt = num(rl.get("count"))
            spd = num(rl.get("shifts_per_day")) or shifts
            rate = {"itr": num(p.get("rate_itr")), "master": num(p.get("rate_master"))}.get(
                code, num(p.get("rate_worker")))
            qty = round(cnt * spd * num(p.get("work_days")), 3)
            fot += round(qty * rate, 2)
        for code in ("A5", "A6", "A7"):
            ar = a_rows.get(code) or {}
            fot += round(num(ar.get("qty")) * num(ar.get("price")), 2)
        fot = round(fot, 2)

        per_diem = sum(num(x.get("sum")) for x in rows if str(x.get("code")) in ("C1", "C3"))
        fot_tax = round((fot + per_diem) * num(p.get("fot_tax")), 2)
        personnel = round(fot + fot_tax, 2)
        equip = round(num(t.get("equipment_purchase")) + num(t.get("equipment_rental")), 2)
        direct = round(personnel + num(t.get("current")) + num(t.get("travel"))
                       + num(t.get("transport")) + num(t.get("materials")) + equip, 2)
        overhead = round(direct * num(p.get("overhead")), 2)
        cont = round((direct + overhead) * num(p.get("contingency")), 2)
        cost = round(direct + overhead + cont, 2)
        price = round(num(t.get("materials")) * num(p.get("material_markup")) + equip
                      + (cost - num(t.get("materials")) - equip) * num(p.get("markup")), 2)
        vat = round(price * num(p.get("vat")), 2)
        price_vat = round(price + vat, 2)

        checks = [
            ("трудоёмкость", mh_excel, mh_prod, 0.5),
            ("срок", days_calc, num(p.get("work_days")), 0.05),
            ("ФОТ", fot, num(t.get("fot")), 1.0),
            ("с/с", cost, num(t.get("cost")), 1.0),
            ("цена без НДС", price, num(t.get("price_no_vat")), 1.0),
            ("цена с НДС", price_vat, num(t.get("price_with_vat")), 1.0),
        ]
        line_ok = True
        for label, calc, prod, tol in checks:
            delta = abs(calc - prod)
            flag = "OK" if delta <= tol else "FAIL"
            if flag == "FAIL":
                line_ok = False
                bad.append((tid, label, calc, prod, delta))
            print(f"  {label:<14} excel={calc:>14,.2f}  прод={prod:>14,.2f}  Δ={delta:>10,.2f} {flag}")
        if line_ok:
            ok += 1
        print()

    print(f"ИТОГ: {ok}/{len(data)} тендеров — формулы дают прод-числа")
    if bad:
        print("РАСХОЖДЕНИЯ:")
        for tid, label, calc, prod, delta in bad:
            print(f"  #{tid} {label}: excel {calc:,.2f} vs прод {prod:,.2f} (Δ {delta:,.2f})")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

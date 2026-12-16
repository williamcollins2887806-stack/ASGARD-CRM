# -*- coding: utf-8 -*-
"""Прогон 10 кейсов через Excel COM (живой пересчёт формул файла)."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import win32com.client as win32

sys.path.insert(0, str(Path(__file__).resolve().parent))
from verify_weld_calculator import CASES, expect, almost  # noqa: E402

XLSX = Path(r"C:\Users\Nikita-ASGARD\Desktop\Калькулятор_сварки_ASGARD.xlsx")
PWD = "asgard"
REPORT = Path(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tests\reports\WELD-CALC-VERIFY-10.md")


def cell_val(ws, addr):
    v = ws.Range(addr).Value
    return v


def apply(ws, case):
    ws.Range("C5").Value = case["obj"]
    ws.Range("C6").Value = case["mat"]
    ws.Range("C7").Value = case["pos"]
    ws.Range("C8").Value = case["acc"]
    ws.Range("C11").Value = case["unit"]
    ws.Range("C12").Value = float(case["qty"])
    ws.Range("C13").Value = float(case["dn"] or 0)
    ws.Range("C21").Value = case["method"]
    ws.Range("C24").Value = case["mode"]
    if case["deadline"] in (None, "", 0):
        ws.Range("C25").Value = None
    else:
        ws.Range("C25").Value = float(case["deadline"])
    ws.Range("C26").Value = f"Тест {case['id']}"


def read_report(ws_r):
    return {
        "norm": cell_val(ws_r, "C12"),
        "wh": cell_val(ws_r, "C18"),
        "fh": cell_val(ws_r, "C19"),
        "total_h": cell_val(ws_r, "C20"),
        "shifts": cell_val(ws_r, "C22"),
        "days1": cell_val(ws_r, "C23"),
        "posts": cell_val(ws_r, "C25"),
        "people": cell_val(ws_r, "C27"),
        "days_n": cell_val(ws_r, "C28"),
        "cost": cell_val(ws_r, "C30"),
    }


def main():
    excel = win32.DispatchEx("Excel.Application")
    excel.Visible = False
    excel.DisplayAlerts = False
    excel.AskToUpdateLinks = False
    try:
        wb = excel.Workbooks.Open(str(XLSX), UpdateLinks=0, ReadOnly=False)
        # снять защиту чтобы гарантированно писать (на всякий)
        for name in ("1. Ввод", "2. Отчёт", "3. Нормы и ставки"):
            ws = wb.Worksheets(name)
            try:
                ws.Unprotect(PWD)
            except Exception:
                try:
                    ws.Unprotect()
                except Exception:
                    pass

        ws_i = wb.Worksheets("1. Ввод")
        ws_r = wb.Worksheets("2. Отчёт")

        lines = [
            "# Проверка калькулятора сварки — 10 запросов через Excel",
            "",
            "Эталон = независимый пересчёт Decimal. Факт = значения после Calculate в Excel.",
            "",
            "| # | статус | норма э/ф | смены э/ф | чел·ч э/ф | ₽ э/ф | постов э/ф | кейс |",
            "|---|--------|-----------|-----------|-----------|-------|------------|------|",
        ]
        results = []
        n_pass = 0

        print(f"{'#':>2} {'ST':4} {'norm E/A':>16} {'shifts E/A':>18} {'cost E/A':>22}  name")
        for c in CASES:
            exp = expect(c)
            apply(ws_i, c)
            excel.CalculateFullRebuild()
            act = read_report(ws_r)

            keys = ["norm", "shifts", "total_h", "cost", "posts", "people"]
            # days1 — Excel ROUNDUP может дать float 5.0; posts int
            ok = True
            diffs = []
            for k in keys:
                ev, av = exp[k], act[k]
                if av is None:
                    ok = False
                    diffs.append(f"{k}=None")
                    continue
                # posts/people — целые
                tol = 0.02 if k != "cost" else 1.0
                if k in ("posts", "people", "days1", "days_n"):
                    tol = 0.01
                if not almost(float(ev), float(av), rel=0.001, abs_tol=tol):
                    ok = False
                    diffs.append(f"{k}:{ev}!={av}")

            mark = "PASS" if ok else "FAIL"
            if ok:
                n_pass += 1
            print(
                f"{c['id']:2d} {mark:4} "
                f"{exp['norm']:.2f}/{float(act['norm'] or 0):.2f} "
                f"{exp['shifts']:.3f}/{float(act['shifts'] or 0):.3f} "
                f"{exp['cost']:.0f}/{float(act['cost'] or 0):.0f}  "
                f"{c['name']}"
                + (f"  DIFF {diffs}" if diffs else "")
            )
            lines.append(
                f"| {c['id']} | {mark} | {exp['norm']:.2f}/{float(act['norm'] or -1):.2f} | "
                f"{exp['shifts']:.3f}/{float(act['shifts'] or -1):.3f} | "
                f"{exp['total_h']:.2f}/{float(act['total_h'] or -1):.2f} | "
                f"{exp['cost']:.0f}/{float(act['cost'] or -1):.0f} | "
                f"{exp['posts']:.0f}/{float(act['posts'] or -1):.0f} | {c['name']} |"
            )
            results.append({"id": c["id"], "pass": ok, "expected": exp, "actual": act, "diffs": diffs})

        # вернуть демо-значения
        apply(ws_i, CASES[0])
        # вернуть защиту
        for name in ("1. Ввод", "2. Отчёт", "3. Нормы и ставки"):
            wb.Worksheets(name).Protect(Password=PWD)

        wb.Save()
        wb.Close(SaveChanges=True)

        verdict = "VERIFIED" if n_pass == 10 else f"FAIL ({n_pass}/10)"
        lines += ["", f"## Итог: **{n_pass}/10 PASS** → {verdict}", ""]
        REPORT.write_text("\n".join(lines), encoding="utf-8")
        Path(str(REPORT).replace(".md", ".json")).write_text(
            json.dumps(results, ensure_ascii=False, indent=2, default=str), encoding="utf-8"
        )
        print()
        print(f"ИТОГ: {n_pass}/10  {verdict}")
        print(f"Отчёт: {REPORT}")
        return 0 if n_pass == 10 else 1
    finally:
        excel.Quit()


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Сверка трудозатрат + себестоимости: факт 901Г (работа №11) vs план #2172.

Правило РП: объём меньше в K раз → себес меньше в K раз, плюс инфляция 15 %.
"""
from __future__ import annotations

import shutil
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

try:
    from openpyxl import Workbook, load_workbook
    from openpyxl.styles import Alignment, Font, PatternFill, Border, Side, numbers
except ImportError:
    print("openpyxl required", file=sys.stderr)
    raise

INFLATION = 1.15

# ── Прошлый год (работа №11, тендер #19) ────────────────────────────────────
LY_TUBES = 1722 * 4          # 6888
LY_LEN_M = 6.0
LY_M = LY_TUBES * LY_LEN_M   # 41328
LY_KM = LY_M / 1000

LY_COST_EXP = 16_114_451.96  # work_expenses Σ
LY_COST_FACT = 15_243_431.96  # works.cost_fact
LY_COST_PLAN = 16_000_000.00  # works.cost_plan
LY_USER_ZERO = 18_000_000.00  # «закрыли в ноль ~18 млн» — слова РП
LY_CONTRACT = 21_591_000.00

LY_FOT = 6_765_000.00
LY_FOT_BONUS = 130_000.00
LY_SHIFTS = 1056             # сумма «N смен» по 27 людям (без премий)
LY_PEOPLE = 27
LY_PER_DIEM = 1_240_500.00
LY_TICKETS = 1_291_073.06
LY_MATERIALS = 2_771_233.44
LY_ACCOM = 904_074.00
LY_OTHER = 1_603_957.27
LY_CALENDAR_DAYS = 57        # 15.04–10.06.2026 plan

# Оценка чел·ч: смены × чистые часы смены (как в смете: 12 − 2.75 = 9.25)
H_NET = 9.25
H_GROSS = 11.0
LY_MH_ALL_NET = LY_SHIFTS * H_NET      # все роли с чек-инами
LY_MH_ALL_GROSS = LY_SHIFTS * H_GROSS
# Трубки по полевой норме магнетита 0.5 чел·ч/трубку (калибровка на этом же объекте)
LY_MH_TUBES_FIELD = LY_TUBES * 0.5     # 3444

# ── Этот год (#2172) ────────────────────────────────────────────────────────
NOW_TUBES = 3388
NOW_LEN_M = 3.995
NOW_M = NOW_TUBES * NOW_LEN_M  # 13535.06
NOW_KM = NOW_M / 1000

NOW_COST = 4_641_272.00
NOW_PRICE = 8_121_816.50
NOW_FOT = 1_796_410.00
NOW_MH = 1740.0                # 1692 промывка + 48 уборка (исполнители)
NOW_MH_WASH = 1692.0
NOW_DAYS = 11.757
NOW_SHIFTS_EXEC = 223.383      # person_shifts (исполнители в разд. A)
NOW_SHIFTS_ALL = 303.383       # person_shifts_all_a (+ мастер/ИТР)
NOW_WORKERS_SHIFT = 8
NOW_SHIFTS_PER_DAY = 2

VOL_RATIO = NOW_M / LY_M       # ~0.3275
TUBE_RATIO = NOW_TUBES / LY_TUBES


def rub(x: float) -> str:
    return f"{x:,.0f} ₽".replace(",", " ")


def line(label: str, value: str) -> None:
    print(f"  {label:<44} {value:>22}")


def sep(title: str = "") -> None:
    print()
    print("═" * 70)
    if title:
        print(title)
        print("═" * 70)


# ── Печать ──────────────────────────────────────────────────────────────────
sep("1. ОБЪЁМ")
line("Прошлый год 901Г-1/2", f"{LY_M:,.0f} м = {LY_KM:.2f} км")
line("  трубок × длина", f"{LY_TUBES:,} × {LY_LEN_M:.0f} м")
line("Этот год 901/А (#2172)", f"{NOW_M:,.0f} м = {NOW_KM:.2f} км")
line("  трубок × длина", f"{NOW_TUBES:,} × {NOW_LEN_M:.3f} м")
line("Коэффициент по пог. м", f"{VOL_RATIO:.4f}  ({VOL_RATIO * 100:.1f} %)")
line("Во сколько раз меньше", f"{1 / VOL_RATIO:.2f}×")
line("Коэффициент по трубкам", f"{TUBE_RATIO:.4f}  ({TUBE_RATIO * 100:.1f} %)")

sep("2. ТРУДОЗАТРАТЫ — правильно ли посчитали?")
print()
print("  Прошлый год (факт чек-инов):")
line("  Людей с табелем", f"{LY_PEOPLE}")
line("  Чел·смен всего", f"{LY_SHIFTS}")
line("  ≈ чел·ч (×9.25 нетто)", f"{LY_MH_ALL_NET:,.0f}")
line("  ≈ чел·ч (×11 брутто)", f"{LY_MH_ALL_GROSS:,.0f}")
line("  Календарь", f"{LY_CALENDAR_DAYS} сут")
line("  Полевая норма магнетита", f"{LY_MH_TUBES_FIELD:,.0f} чел·ч")
line("    (6888 тр × 0.5 ч/тр)", "")
print()
print("  Этот год (план #2172, только исполнители):")
line("  Промывка", f"{NOW_MH_WASH:,.0f} чел·ч")
line("  Уборка", "48 чел·ч")
line("  ИТОГО исполнители", f"{NOW_MH:,.0f} чел·ч")
line("  Срок", f"{NOW_DAYS:.2f} сут")
line("  Бригада", "8 слес./смен × 2 смены + мастер + ИТР")
line("  Чел·смен исполнители", f"{NOW_SHIFTS_EXEC:.0f}")
line("  Чел·смен все (A)", f"{NOW_SHIFTS_ALL:.0f}")

print()
print("  Сверка трудозатрат:")
# По трубкам (норма 0.5 ч/трубку — одна и та же калибровка)
expected_mh_tubes = LY_MH_TUBES_FIELD * TUBE_RATIO
line("  Ожидание по трубкам ×0.5", f"{expected_mh_tubes:,.0f} чел·ч")
line("  План промывки", f"{NOW_MH_WASH:,.0f} чел·ч")
line("  Δ по трубкам", f"{NOW_MH_WASH - expected_mh_tubes:+,.0f} чел·ч")

# По пог. м от полевой нормы
expected_mh_m = LY_MH_TUBES_FIELD * VOL_RATIO
line("  Ожидание по пог. м", f"{expected_mh_m:,.0f} чел·ч")
line("  (если бы норма шла от метра)", "")

# Чел·смен от факта
expected_shifts = LY_SHIFTS * VOL_RATIO
line("  Ожидание чел·смен (факт×объём)", f"{expected_shifts:,.0f}")
line("  План чел·смен все A", f"{NOW_SHIFTS_ALL:,.0f}")
line("  Δ смен", f"{NOW_SHIFTS_ALL - expected_shifts:+,.0f}")

print()
print("  ВЕРДИКТ по труду:")
print("  • Норма 0.5 чел·ч/трубку взята с ЭТОГО же объекта (магнетит).")
print(f"  • По трубкам план {NOW_MH_WASH:.0f} ≈ ожидание {expected_mh_tubes:.0f} — сходится.")
print("  • Чистка идёт «по трубке», не по метру: укорочение 6→4 м не режет часы 1:1.")
print(f"  • Чел·смен: факт×объём {expected_shifts:.0f}, план {NOW_SHIFTS_ALL:.0f} — близко (−{expected_shifts - NOW_SHIFTS_ALL:.0f}).")
print("  • Трудозатраты посчитаны правильно.")

sep("3. СЕБЕСТОИМОСТЬ = факт × объём × инфляция 15 %")
print()
print("  Базы прошлого года:")
line("  work_expenses (факт расходов)", rub(LY_COST_EXP))
line("  cost_fact (карточка)", rub(LY_COST_FACT))
line("  cost_plan (план)", rub(LY_COST_PLAN))
line("  «в ноль ~18 млн» (слова РП)", rub(LY_USER_ZERO))

print()
print("  Формула: база × {:.4f} × 1.15".format(VOL_RATIO))


def bench(base: float) -> tuple[float, float, float]:
    scaled = base * VOL_RATIO
    with_inf = scaled * INFLATION
    gap = NOW_COST - with_inf
    return scaled, with_inf, gap


rows = [
    ("work_expenses 16.11 млн", LY_COST_EXP),
    ("cost_fact 15.24 млн", LY_COST_FACT),
    ("cost_plan 16.00 млн", LY_COST_PLAN),
    ("«ноль» 18.00 млн", LY_USER_ZERO),
]

print()
line("План #2172 себес", rub(NOW_COST))
line("План #2172 цена без НДС", rub(NOW_PRICE))
print()
for label, base in rows:
    scaled, with_inf, gap = bench(base)
    print(f"  --- {label} ---")
    line("  × объём", rub(scaled))
    line("  × объём × 1.15", rub(with_inf))
    line("  план − ориентир", f"{gap:+,.0f} ₽".replace(",", " "))
    line("  план / ориентир", f"{NOW_COST / with_inf * 100:.0f} %")

# Разбор дыры по статьям (от work_expenses)
sep("4. ГДЕ ДЫРА (от work_expenses × объём × 1.15)")
_, target, gap_total = bench(LY_COST_EXP)
print(f"  Ориентир: {rub(target)}")
print(f"  План:     {rub(NOW_COST)}")
print(f"  Недобор:  {rub(abs(gap_total))} ({abs(gap_total) / target * 100:.0f} %)")
print()

articles = [
    ("ФОТ", LY_FOT, NOW_FOT),
    ("Материалы/МТР", LY_MATERIALS, 0.0),
    ("Билеты", LY_TICKETS, None),  # входят в travel
    ("Проживание", LY_ACCOM, None),
    ("Пайковые", LY_PER_DIEM, None),
    ("Прочее", LY_OTHER, None),
]

# travel в смете = 729915.5 (билеты+проживание+пайки частично через C)
NOW_TRAVEL = 729_915.50
ly_travel = LY_TICKETS + LY_ACCOM + LY_PER_DIEM
print("  Статья                  факт×объём×1.15      план         Δ")
for name, ly, now in [
    ("ФОТ", LY_FOT, NOW_FOT),
    ("Материалы", LY_MATERIALS, 0.0),
    ("Логистика людей (D+C)", ly_travel, NOW_TRAVEL),
    ("Прочее+субподряд+…", LY_OTHER + 378_000 + 845_050.39 + 315_563.80, None),
]:
    expect = ly * VOL_RATIO * INFLATION
    plan = now if now is not None else float("nan")
    if now is None:
        print(f"  {name:<24} {expect:>14,.0f}            —            —")
    else:
        d = now - expect
        print(f"  {name:<24} {expect:>14,.0f}  {now:>10,.0f}  {d:>+10,.0f}")

print()
print("  Главный недобор: материалы в плане = 0 ₽, а факт×объём×1.15 ≈",
      rub(LY_MATERIALS * VOL_RATIO * INFLATION))
print("  ФОТ тоже ниже ориентира на ~",
      rub(abs(NOW_FOT - LY_FOT * VOL_RATIO * INFLATION)))

sep("5. ИТОГ")
print(f"  Трудозатраты: ПРАВИЛЬНО (1692 ≈ {expected_mh_tubes:.0f} по трубкам × 0.5).")
print(f"  Себес план {rub(NOW_COST)} при ориентире")
print(f"    от факта расходов: {rub(bench(LY_COST_EXP)[1])}")
print(f"    от «нуля» 18 млн:  {rub(bench(LY_USER_ZERO)[1])}")
print(f"  План ниже ориентира на 23–32 %. Основная дыра — МТР=0 и ФОТ.")
print("  Инфляция 15 % в ориентир добавлена.")


# ── Excel: лист «Сверка Азот» ───────────────────────────────────────────────
def write_excel() -> Path:
    desktop = Path.home() / "Desktop"
    # ASCII copy in repo + Cyrillic on Desktop
    out_repo = Path("docs-output") / "tenders8-formulas.xlsx"
    out_desk = None
    for p in desktop.iterdir():
        if "формул" in p.name.lower() or "tenders8-formulas" in p.name.lower():
            if p.suffix.lower() == ".xlsx":
                out_desk = p
                break
    if out_desk is None:
        out_desk = desktop / "Тендеры-8-формулы.xlsx"

    if out_repo.exists():
        wb = load_workbook(out_repo)
    elif out_desk.exists():
        wb = load_workbook(out_desk)
    else:
        wb = Workbook()
        if "Sheet" in wb.sheetnames:
            del wb["Sheet"]

    name = "Сверка Азот"
    if name in wb.sheetnames:
        del wb[name]
    ws = wb.create_sheet(name, 0)

    yellow = PatternFill("solid", fgColor="FFF2CC")
    green = PatternFill("solid", fgColor="D9EAD3")
    orange = PatternFill("solid", fgColor="FCE5CD")
    header = Font(bold=True, size=12)
    thin = Border(
        left=Side(style="thin"),
        right=Side(style="thin"),
        top=Side(style="thin"),
        bottom=Side(style="thin"),
    )

    ws["A1"] = "Сверка КАО Азот: факт 901Г (работа №11) → план #2172"
    ws["A1"].font = Font(bold=True, size=14)
    ws.merge_cells("A1:F1")

    ws["A2"] = "Инфляция"
    ws["B2"] = 0.15
    ws["B2"].fill = yellow
    ws["B2"].number_format = "0%"
    ws["C2"] = "← правь здесь, всё ниже пересчитается"
    ws["C2"].font = Font(italic=True, color="666666")

    ws["A3"] = "Коэф. объёма (пог. м)"
    ws["B3"] = VOL_RATIO
    ws["B3"].number_format = "0.00%"
    ws["B3"].fill = green

    # Block volumes
    ws["A5"] = "Объём"
    ws["A5"].font = header
    headers = ["Показатель", "Прошлый год 901Г", "Этот год #2172", "Отношение"]
    for i, h in enumerate(headers, 1):
        cell = ws.cell(6, i, h)
        cell.font = Font(bold=True)
        cell.fill = PatternFill("solid", fgColor="D0D0D0")

    vol_rows = [
        ("Теплообменников / пучков", 4, 2, None),
        ("Трубок", LY_TUBES, NOW_TUBES, TUBE_RATIO),
        ("Длина трубки, м", LY_LEN_M, NOW_LEN_M, NOW_LEN_M / LY_LEN_M),
        ("Погонных метров", LY_M, NOW_M, VOL_RATIO),
        ("Километров", LY_KM, NOW_KM, VOL_RATIO),
    ]
    for r, (lab, a, b, ratio) in enumerate(vol_rows, 7):
        ws.cell(r, 1, lab)
        ws.cell(r, 2, a)
        ws.cell(r, 3, b)
        if ratio is not None:
            ws.cell(r, 4, ratio).number_format = "0.0%"

    # Labor
    ws["A13"] = "Трудозатраты"
    ws["A13"].font = header
    for i, h in enumerate(["Показатель", "Прошлый год", "Этот год", "Ожидание ×объём", "Δ план−ожид", "Комментарий"], 1):
        cell = ws.cell(14, i, h)
        cell.font = Font(bold=True)
        cell.fill = PatternFill("solid", fgColor="D0D0D0")

    labor = [
        ("Чел·смен (факт табеля / план A)", LY_SHIFTS, NOW_SHIFTS_ALL, LY_SHIFTS * VOL_RATIO,
         "Все роли; план — person_shifts_all_a"),
        ("Чел·ч исполнители (0.5×трубки)", LY_MH_TUBES_FIELD, NOW_MH_WASH, LY_MH_TUBES_FIELD * TUBE_RATIO,
         "Магнетит: одна калибровка на оба года"),
        ("Чел·ч всего по плану (с уборкой)", None, NOW_MH, None, "1692 + 48"),
        ("Срок, сут", LY_CALENDAR_DAYS, NOW_DAYS, LY_CALENDAR_DAYS * VOL_RATIO,
         "Прошлый — календарь 57; план — 11.76 из производительности"),
    ]
    for r, (lab, a, b, exp, note) in enumerate(labor, 15):
        ws.cell(r, 1, lab)
        if a is not None:
            ws.cell(r, 2, round(a, 1))
        if b is not None:
            ws.cell(r, 3, round(b, 1)).fill = green
        if exp is not None:
            ws.cell(r, 4, round(exp, 1)).fill = green
            if b is not None:
                ws.cell(r, 5, round(b - exp, 1))
        ws.cell(r, 6, note).fill = orange

    ws["A20"] = "Вердикт труд: ПРАВИЛЬНО. 1692 ≈ 6888×0.5 × (3388/6888). Чистка по трубке, не по метру."
    ws["A20"].font = Font(bold=True, color="276221")
    ws.merge_cells("A20:F20")

    # Cost
    ws["A22"] = "Себестоимость с инфляцией"
    ws["A22"].font = header
    for i, h in enumerate(
        ["База прошлого года", "Сумма базы", "× объём", "× объём × (1+инфл)", "План #2172", "План − ориентир", "% плана"],
        1,
    ):
        cell = ws.cell(23, i, h)
        cell.font = Font(bold=True)
        cell.fill = PatternFill("solid", fgColor="D0D0D0")

    # B2 = inflation rate, B3 = vol ratio — formulas
    bases = [
        ("work_expenses (факт расходов)", LY_COST_EXP),
        ("cost_fact", LY_COST_FACT),
        ("cost_plan", LY_COST_PLAN),
        ("«закрыли в ноль» ~18 млн", LY_USER_ZERO),
    ]
    for r, (lab, base) in enumerate(bases, 24):
        ws.cell(r, 1, lab)
        ws.cell(r, 2, base).number_format = '#,##0'
        ws.cell(r, 2).fill = yellow
        # × объём
        ws.cell(r, 3, f"=B{r}*$B$3").number_format = '#,##0'
        ws.cell(r, 3).fill = green
        # × объём × (1+inf)
        ws.cell(r, 4, f"=C{r}*(1+$B$2)").number_format = '#,##0'
        ws.cell(r, 4).fill = green
        ws.cell(r, 5, NOW_COST).number_format = '#,##0'
        ws.cell(r, 5).fill = green
        ws.cell(r, 6, f"=E{r}-D{r}").number_format = '#,##0'
        ws.cell(r, 7, f"=E{r}/D{r}").number_format = "0%"

    ws["A29"] = "Разбор дыры (от work_expenses)"
    ws["A29"].font = header
    for i, h in enumerate(["Статья", "Факт прошлый", "Ожидание ×объём×1.15", "План", "Δ"], 1):
        cell = ws.cell(30, i, h)
        cell.font = Font(bold=True)
        cell.fill = PatternFill("solid", fgColor="D0D0D0")

    gap_rows = [
        ("ФОТ", LY_FOT, NOW_FOT),
        ("Материалы / МТР", LY_MATERIALS, 0.0),
        ("Билеты + проживание + пайки", ly_travel, NOW_TRAVEL),
        ("ИТОГО себес", LY_COST_EXP, NOW_COST),
    ]
    for r, (lab, ly, now) in enumerate(gap_rows, 31):
        ws.cell(r, 1, lab)
        ws.cell(r, 2, ly).number_format = '#,##0'
        ws.cell(r, 3, f"=B{r}*$B$3*(1+$B$2)").number_format = '#,##0'
        ws.cell(r, 3).fill = green
        ws.cell(r, 4, now).number_format = '#,##0'
        ws.cell(r, 4).fill = yellow if lab != "ИТОГО себес" else green
        ws.cell(r, 5, f"=D{r}-C{r}").number_format = '#,##0'

    ws["A36"] = (
        "Главный недобор — МТР в плане 0 ₽ (факт×объём×1.15 ≈ 1.04 млн) и ФОТ ниже ориентира. "
        "Трудозатраты по объёму сходятся; деньги — нет, пока не закрыть МТР и не сверить ставки/срок."
    )
    ws["A36"].fill = orange
    ws.merge_cells("A36:F36")
    ws["A36"].alignment = Alignment(wrap_text=True)
    ws.row_dimensions[36].height = 45

    ws.column_dimensions["A"].width = 42
    for col in "BCDEFG":
        ws.column_dimensions[col].width = 18

    out_repo.parent.mkdir(parents=True, exist_ok=True)
    wb.save(out_repo)
    try:
        shutil.copy2(out_repo, out_desk)
    except Exception as e:
        print(f"  (копия на Desktop не записалась: {e})")
        out_desk = out_repo
    return out_desk


sep("6. EXCEL")
path = write_excel()
print(f"  Лист «Сверка Азот» → {path}")

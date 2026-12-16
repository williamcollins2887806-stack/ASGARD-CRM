# -*- coding: utf-8 -*-
"""
Реконсиляция: где двойной счёт и какая себестоимость защитима.
Сравниваем три независимых подхода.
"""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)

HERE = os.path.dirname(os.path.abspath(__file__))
L = json.load(open(os.path.join(HERE, "_lsr_data.json"), encoding="utf-8"))
F = json.load(open(os.path.join(HERE, "_cost_full.json"), encoding="utf-8"))
n = lambda v: D(str(v))

print("=" * 96)
print("ПРОВЕРКА НА ДВОЙНОЙ СЧЁТ")
print("=" * 96)

sand_total = n(F["sand"])
sand_qty = n(L["vols"]["v_sand"])
print(f"\nПесок: {sand_qty:,.0f} м3 × 2 600 ₽ = {sand_total:,.0f} ₽")
print("  В цену 2 600 ₽/м3 я заложил карьер + ВОЗКУ.")
print("  Но 21 автосамосвал в парке (13×20т + 8×10т) тоже оплачен амортизацией.")
print("  → ДВОЙНОЙ СЧЁТ. Правильно: карьер отдельно (~600 ₽/м3), возка — в технике.")

sand_only = Q2(sand_qty * D("600"))
sand_haul = sand_total - sand_only
print(f"  карьер {sand_qty:,.0f} × 600 = {sand_only:,.0f}")
print(f"  возка  = {sand_haul:,.0f} (должна сидеть в стоимости техники)")

print("\n" + "=" * 96)
print("ТРИ НЕЗАВИСИМЫХ ПОДХОДА К СЕБЕСТОИМОСТИ")
print("=" * 96)

# --- Подход 1: по ФЕР (смета)
p1 = n(L["sums"]["total"])
print(f"\n1. По ФЕР-2020 с индексами (сметный метод)")
print(f"   {p1:,.0f} ₽")
print("   Плюс: проверяемо, сметчик сверит до рубля.")
print("   Минус: индексы Минстроя отстают от реальных цен ЯНАО. ЭМ в ФЕР считается")
print("          по базовым ценам 2000 г. × 21,52 — это НЕ реальная стоимость машин.")

# --- Подход 2: ресурсный (мой пересчёт с полным парком)
p2 = n(F["cost"])
print(f"\n2. Ресурсный: ФОТ по ПОС + ГСМ ПОС + парк 94 ед. + материалы + прочее")
print(f"   {p2:,.0f} ₽")
print("   Плюс: учитывает реальный парк из табл. 5.1 ПОС.")
print("   Минус: (а) двойной счёт по песку; (б) предполагает ПОКУПКУ всего парка")
print("          заново — а 741 млн парка у подрядчика уже есть.")

# корректировки
adj_sand = -sand_haul                       # убираем возку из материалов
adj_amort = -Q2(n(F["amort"]) * D("0.55"))  # 55 % парка — своя, уже самортизированная
adj_repair = -Q2(n(F["repair"]) * D("0.55"))
adj_insur = -Q2(n(F["insur_tech"]) * D("0.55"))
# аренда того, чего нет: 45 % парка в аренду по 2,5 % стоимости в месяц × 10 мес
rent = Q2(n(F["park_val"]) * D("0.45") * D("0.025") * D("10"))
adj = adj_sand + adj_amort + adj_repair + adj_insur + rent
p2_adj = Q2(p2 + adj)
print(f"\n   Корректировки:")
print(f"     убрать возку песка из материалов (она в технике)      {adj_sand:>15,.0f}")
print(f"     парк: 55 % своя (не покупаем) — снять амортизацию     {adj_amort:>15,.0f}")
print(f"     снять ремонт на свою часть                            {adj_repair:>15,.0f}")
print(f"     снять страхование на свою часть                       {adj_insur:>15,.0f}")
print(f"     аренда 45 % парка: 2,5 %/мес × 10 мес                 {rent:>15,.0f}")
print(f"   СКОРРЕКТИРОВАННАЯ СЕБЕСТОИМОСТЬ                        {p2_adj:>15,.0f}")

# --- Подход 3: бенчмарк по аналогам
print(f"\n3. Бенчмарк: удельная стоимость 1 км арктической ВОЛС")
print(f"   Известные аналоги 2023–2026: 8–13 млн ₽/км (с материалами, без НДС)")
for lo, hi in ((D("8000000"), D("13000000")),):
    q = n(L["vols"]["l_km"])
    print(f"   {lo:,.0f}–{hi:,.0f} ₽/км × {q:.3f} км = {Q2(lo*q):,.0f} – {Q2(hi*q):,.0f} ₽")
print(f"   Моя смета: {Q2(p1/q):,.0f} ₽/км, пересчёт: {Q2(p2_adj/q):,.0f} ₽/км")

print("\n" + "=" * 96)
print("ИТОГ: ДИАПАЗОН СЕБЕСТОИМОСТИ")
print("=" * 96)
lo = p1
mid = p2_adj
hi = p2
print(f"   нижняя (по ФЕР)          {lo:,.0f}")
print(f"   средняя (реалистичная)   {mid:,.0f}")
print(f"   верхняя (покупка парка)  {hi:,.0f}")
print()
kp = n(L["sums"]["kp_disc"])
for name, c in (("по ФЕР", lo), ("реалистичная", mid), ("покупка парка", hi)):
    print(f"   прибыль при цене {kp:,.0f} и себестоимости {name:<16} = {Q2(kp-c):>15,.0f}  ({Q2((kp-c)/kp*100):>6} %)")

print("=" * 96)

out = os.path.join(HERE, "_cost_range.json")
with open(out, "w", encoding="utf-8") as f:
    json.dump(dict(lo=str(lo), mid=str(mid), hi=str(hi),
                   p2=str(p2), p2_adj=str(p2_adj),
                   adj=str(adj), adj_sand=str(adj_sand), adj_amort=str(adj_amort),
                   adj_repair=str(adj_repair), adj_insur=str(adj_insur), rent=str(rent),
                   sand_only=str(sand_only), sand_haul=str(sand_haul),
                   kp=str(kp)), f, ensure_ascii=False, indent=2)
print("wrote", out)

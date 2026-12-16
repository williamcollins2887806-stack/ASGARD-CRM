import json, sys, os
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
H = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools"
S = json.load(open(os.path.join(H, "_gp_summary.json"), encoding="utf-8"))
G = json.load(open(os.path.join(H, "_gp_gnb.json"), encoding="utf-8"))
R2 = json.load(open(os.path.join(H, "_razbor2.json"), encoding="utf-8"))
R3 = json.load(open(os.path.join(H, "_razbor3.json"), encoding="utf-8"))
n = lambda v: D(str(v))

smr = n(S["totals"]["smr"]); mat = n(S["totals"]["other"]); grand = n(S["totals"]["grand"])
trud_work = n(S["totals"]["trud_all"]); trud_mach = n(S["totals"]["mech_all"])
gnb_gp = n(G["total_gnb"]); gnb_m = n(G["total_m"])

# наши данные
our_smr = D("570752046")     # СМР по ФЕР в текущих ценах (2026)
our_total = n(R2["cost"])
our_gnb = n(R2["gnb_mine"])
our_trud = D("112389")        # из сметы

# Игорь
igor_gnb = n(R3["gnb_sub"]); igor_zim = n(R3["zim_sub"]); igor_total = n(R2["igor"])

print("=" * 120)
print("СВОДНАЯ ТАБЛИЦА: ГАЗПРОМ vs МЫ vs ИГОРЬ")
print("=" * 120)
print(f"{'Показатель':<44}{'Газпром':>22}{'Мы (ФЕР)':>22}{'Игорь':>22}")
print("-" * 110)

def row(name, gp, mine, igor):
    g = f"{gp:,.0f}" if gp is not None else "—"
    m = f"{mine:,.0f}" if mine is not None else "—"
    i = f"{igor:,.0f}" if igor is not None else "—"
    print(f"{name:<44}{g:>22}{m:>22}{i:>22}")

row("Сметная стоимость (без НДС)", grand, our_total, igor_total)
row("  в т.ч. СМР", smr, our_smr, None)
row("  в т.ч. материалы/оборудование", mat, n(R2["cable"]) + n(R2["perevoz"]) + 38000000, None)
row("", None, None, None)
row("ГНБ", gnb_gp, our_gnb, igor_gnb)
row("  проходка, м", gnb_m, D("4778"), D("4778"))
row("  цена за 1 м", gnb_gp / gnb_m, our_gnb / D("4778"), igor_gnb / D("4778"))
row("", None, None, None)
row("Зимник", D("0"), n(R2["zim_mine"]), igor_zim)
row("Трудоёмкость рабочих, чел-ч", trud_work, our_trud, None)
row("Трудоёмкость механизаторов, чел-ч", trud_mach, D("0"), None)
row("ИТОГО трудоёмкость, чел-ч", trud_work + trud_mach, our_trud, None)

print("\n" + "=" * 120)
print("КЛЮЧЕВЫЕ РАСХОЖДЕНИЯ")
print("=" * 120)
print(f"1. ЗИМНИК: у Газпрома в сметах — НОЛЬ позиций. Ни одной.")
print(f"   Мы заложили {n(R2['zim_mine']):,.0f} ₽, Игорь просит {igor_zim:,.0f} ₽.")
print(f"   Зимник финансируется ОТДЕЛЬНО (глава 8/9 ССР) или подрядчик строит за свой счёт.")
print()
print(f"2. ГНБ: Газпром {gnb_gp/n(gnb_m):,.0f} ₽/м, мы {our_gnb/D('4778'):,.0f} ₽/м, "
      f"Игорь {igor_gnb/D('4778'):,.0f} ₽/м")
print(f"   Газпром считает по ГЭСН04-01-086-03 (база 01.01.2022, цены 01.01.2025)")
print(f"   Мы по ФЕР 25-10-001-01 (база 01.01.2000, цены 2026)")
print(f"   Разница методик: {gnb_gp/our_gnb:.2f}×")
print()
print(f"3. ТРУДОЁМКОСТЬ: Газпром {trud_work+trud_mach:,.0f} чел-ч, мы {our_trud:,.0f} чел-ч")
print(f"   Разница: {(trud_work+trud_mach)/our_trud:.2f}×")
print(f"   Причина: Газпром считает в ресурсном методе (ГЭСН-2022), мы в базисно-индексном (ФЕР-2020).")
print()
print(f"4. ЦЕНА: Газпром {grand:,.0f} ₽ в ценах 01.01.2025")
print(f"   Это ровно та база, что в КП: 430 378,86 тыс. руб")
print(f"   После индекса 1,22 (IV кв. 2026) = {grand*D('1.22'):,.0f} ₽")
print(f"   Плюс зимник, ВЗиС, прочие = выходит на 1,63 млрд с НДС")

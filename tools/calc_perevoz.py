import sqlite3, sys, json, os
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

L = json.load(open(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_lsr2.json", encoding="utf-8"))
n = lambda v: D(str(v))

def perevoz_price(km):
    """Цена перевозки 1 т груза I класса на расстояние km (базис 2000)."""
    km = int(km)
    if km <= 60:
        code = f"03-21-01-{km:03d}"
        r = c.execute("SELECT price_cost FROM rates WHERE code=? AND base_type='ФССЦпг-2020'", (code,)).fetchone()
        return D(str(r["price_cost"])) if r else None
    # >60: берём ближайшую кратную 10 вверх
    up = ((km + 9) // 10) * 10
    code = f"03-21-01-{up:03d}"
    r = c.execute("SELECT price_cost FROM rates WHERE code=? AND base_type='ФССЦпг-2020'", (code,)).fetchone()
    return D(str(r["price_cost"])) if r else None

print("=" * 100)
print("ПЕРЕВОЗКА ГРУЗОВ — цены ФССЦпг-2020 (базис 01.01.2000), 1 т, I класс")
print("=" * 100)
for km in (30, 40, 60, 70, 90, 100):
    p = perevoz_price(km)
    print(f"  {km:>3} км → {p:>8} руб/т")

# --- объёмы
V_SAND = n(L["vols"]["v_sand"])
V_OTKHOD = n(L["vols"]["v_otkhod"])
L_CABLE = n(L["vols"]["l_cable"])
GNB = n(L["vols"]["gnb"])
PLOT_SAND = D("1.6")
PLOT_GRUNT = D("1.6")

print("\n" + "=" * 100)
print("ОБЪЁМЫ ПЕРЕВОЗОК")
print("=" * 100)
sand_t = V_SAND * PLOT_SAND
otkhod_t = V_OTKHOD * PLOT_GRUNT
cable_t = L_CABLE * D("0.6")
pipe_t = GNB * D("2") * D("0.0028")
print(f"  песок {V_SAND:,.0f} м3      × 1,6 = {sand_t:>10,.0f} т   плечо 40 км")
print(f"  грунт/шлам {V_OTKHOD:,.0f} м3  × 1,6 = {otkhod_t:>10,.0f} т   плечо 93 км")
print(f"  кабель {L_CABLE} км         × 0,6 = {cable_t:>10,.0f} т   плечо 97 км")
print(f"  труба ПЭ {GNB*2:,.0f} м        ×0,0028 = {pipe_t:>8,.0f} т   плечо 68 км")

print("\n" + "=" * 100)
print("РАСЧЁТ СТОИМОСТИ ПЕРЕВОЗКИ (базис 2000)")
print("=" * 100)
rows = [
    ("Песок с карьера №157 до трассы", sand_t, 40),
    ("Излишки грунта и шлам на полигон", otkhod_t, 93),
    ("Кабель ВОК от ст. Карская", cable_t, 97),
    ("Труба ПЭ от ст. Карская", pipe_t, 68),
]
tot_b = D("0")
tot_t = D("0")
for name, tons, km in rows:
    p = perevoz_price(km)
    cost = Q2(tons * p)
    tot_b += cost
    tot_t += tons
    print(f"  {name:<42} {tons:>9,.0f} т × {p:>7} = {cost:>14,.2f}")
print(f"  {'ИТОГО':<42} {tot_t:>9,.0f} т        {tot_b:>14,.2f} руб (базис)")

print("\n" + "=" * 100)
print("ПЕРЕСЧЁТ В ТЕКУЩИЕ ЦЕНЫ")
print("=" * 100)
# ФССЦпг индексируется по индексу ЭМ (эксплуатация машин) или отдельным индексом перевозок
# по письму Минстроя для ЯНАО индекс на перевозки автотранспортом ~ 21,52 (как ЭМ)
IDX_PEREV = D("21.52")
perev_t = Q2(tot_b * IDX_PEREV)
print(f"  базис:    {tot_b:,.2f} руб")
print(f"  индекс:   {IDX_PEREV} (по ЭМ, ЯНАО 1 зона)")
print(f"  текущие:  {perev_t:,.2f} руб")

print("\n" + "=" * 100)
print("СРАВНЕНИЕ С МОЕЙ СМЕТОЙ")
print("=" * 100)
S = L["sums"]
total_now = n(S["total"])
print(f"  Себестоимость СЕЙЧАС:        {total_now:>16,.2f}")
print(f"  Плюс перевозка:              {perev_t:>16,.2f}")
total_new = total_now + perev_t
print(f"  Себестоимость С перевозкой:  {total_new:>16,.2f}")
print(f"\n  Цена КП после скидки:        {n(S['kp_disc']):>16,.2f}")
print(f"  Прибыль Бикара БЫЛА:         {n(S['kp_disc'])-total_now:>16,.0f}")
print(f"  Прибыль Бикара СТАНЕТ:       {n(S['kp_disc'])-total_new:>16,.0f}")
print(f"  Маржа:                       {(n(S['kp_disc'])-total_new)/n(S['kp_disc'])*100:>15.1f} %")

# сохраним
out = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_perevoz.json"
with open(out, "w", encoding="utf-8") as f:
    json.dump(dict(
        rows=[[a, str(b), c, str(Q2(b * perevoz_price(c)))] for a, b, c in rows],
        total_base=str(tot_b), total_tons=str(tot_t),
        idx=str(IDX_PEREV), total_current=str(perev_t),
        total_before=str(total_now), total_after=str(total_new),
        kp_disc=str(n(S['kp_disc'])),
        margin_before=str(n(S['kp_disc'])-total_now),
        margin_after=str(n(S['kp_disc'])-total_new),
    ), f, ensure_ascii=False, indent=2)
print(f"\nwrote {out}")

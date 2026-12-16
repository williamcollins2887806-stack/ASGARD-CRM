# -*- coding: utf-8 -*-
"""
Разбор новой цены Газпроминвеста (1,63 млрд с НДС) и цифр Игоря (470 ГНБ / 420 зимник).
Считаем по нашей смете: ГНБ, зимник, кабель, всё остальное. Плюс разбор 1,1 млрд.
"""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)

HERE = os.path.dirname(os.path.abspath(__file__))
L = json.load(open(os.path.join(HERE, "_lsr2.json"), encoding="utf-8"))
n = lambda v: D(str(v))

S, V, IDX = L["sums"], L["vols"], L["idx"]
OT, EM, MAT = n(IDX["ot"]), n(IDX["em"]), n(IDX["mat"])

def sec_current(sec):
    """Стоимость раздела в текущих ценах + разбивка."""
    items = [w for w in L["work"] if w["section"] == sec]
    ozp = sum((n(w["ozp"]) for w in items), D("0"))
    em = sum((n(w["em"]) for w in items), D("0"))
    zpm = sum((n(w["zpm"]) for w in items), D("0"))
    mat = sum((n(w["mat"]) for w in items), D("0"))
    nr = sum((n(w["nr_sum"]) for w in items), D("0"))
    sp = sum((n(w["sp_sum"]) for w in items), D("0"))
    pz = sum((n(w["pz"]) for w in items), D("0"))
    cur_ozp = Q2(ozp * OT)
    cur_em = Q2((em - zpm) * EM + zpm * OT)
    cur_mat = Q2(mat * MAT)
    cur_pz = cur_ozp + cur_em + cur_mat
    cur_nr = Q2(nr * OT)
    cur_sp = Q2(sp * OT)
    return dict(sec=sec, npos=len(items), pz_base=Q2(pz), ozp=Q2(ozp), em=Q2(em),
                zpm=Q2(zpm), mat=Q2(mat), nr=Q2(nr), sp=Q2(sp),
                cur_ozp=cur_ozp, cur_em=cur_em, cur_mat=cur_mat,
                cur_pz=cur_pz, cur_nr=cur_nr, cur_sp=cur_sp,
                cur_total=Q2(cur_pz + cur_nr + cur_sp))

SECS = {s: sec_current(s) for s in "1234567"}

print("=" * 104)
print("НОВАЯ ЦЕНА И ЧТО ОНА ЗНАЧИТ")
print("=" * 104)
NEW_VAT = D("1630000000")
NEW_NO = Q2(NEW_VAT / D("1.22"))
OLD_VAT = n(S["kp_vat"]); OLD_NO = n(S["kp_no"])
COST = n(S["total"])
print(f"  Было по КП:          {OLD_VAT:>18,.0f} с НДС  →  {OLD_NO:>18,.0f} без НДС")
print(f"  Стало (Газпроминвест): {NEW_VAT:>16,.0f} с НДС  →  {NEW_NO:>18,.0f} без НДС")
print(f"  СНИЖЕНИЕ:            {NEW_VAT-OLD_VAT:>18,.0f} с НДС = {(NEW_VAT-OLD_VAT)/OLD_VAT*100:>6.1f} %")
print()
print(f"  Наша себестоимость по смете:        {COST:>18,.0f}")
print(f"  Маржа при новой цене (без скидки):  {NEW_NO-COST:>18,.0f}  = {(NEW_NO-COST)/NEW_NO*100:>5.1f} %")
print(f"  Если отдать Бикару 100 млн скидки:")
print(f"     ему достанется:                  {NEW_NO-D("100000000"):>18,.0f}")
print(f"     его маржа по нашей смете:        {NEW_NO-D('100000000')-COST:>18,.0f}  = {(NEW_NO-D('100000000')-COST)/(NEW_NO-D('100000000'))*100:>5.1f} %")

print("\n" + "=" * 104)
print("РАЗЛОЖЕНИЕ НАШЕЙ СМЕТЫ ПО РАЗДЕЛАМ (текущие цены)")
print("=" * 104)
NAMES = {"1": "Рекультивация", "2": "Земляные работы (траншея)",
         "3": "Прокладка ВОК и монтаж", "4": "Переходы ГНБ",
         "5": "Зимник (строительство)", "6": "ВЗиС: блок-контейнеры",
         "7": "ПНР: измерения ВОЛС"}
print(f"{'Разд':<5}{'Наименование':<34}{'Поз':>4}{'Прямые':>16}{'НР+СП':>15}{'ВСЕГО':>16}")
tot_sec = D("0")
for s in "1234567":
    d = SECS[s]
    print(f"{s:<5}{NAMES[s]:<34}{d['npos']:>4}{d['cur_pz']:>16,.0f}{d['cur_nr']+d['cur_sp']:>15,.0f}{d['cur_total']:>16,.0f}")
    tot_sec += d["cur_total"]
print(f"{'':<5}{'ИТОГО СМР':<34}{'':>4}{'':>16}{'':>15}{tot_sec:>16,.0f}")
print(f"\n  Сверка с s['smr_t'] = {n(S['smr_t']):,.2f}  →  {'OK' if abs(tot_sec - n(S['smr_t'])) < 1 else 'РАСХОЖДЕНИЕ'}")

# ---------------- ГНБ
print("\n" + "=" * 104)
print("ГНБ: СКОЛЬКО ВЫХОДИТ ПО НАШЕЙ СМЕТЕ")
print("=" * 104)
g = SECS["4"]
GNB_M = n(V["gnb"]); GNB_N = V["gnb_n"]
# материалы ГНБ
truba = D("780") * GNB_M * 2
bent = n(V["bent"]) * D("24500")
kot = D(V["kot"]) * D("42000")
# перевозка трубы ПЭ (из перевозок)
truba_t = GNB_M * 2 * D("0.0028")
perev_truba = next((n(x["base"]) for x in L["perevoz"] if "трубы ПЭ" in x["name"]), D("0"))
perev_truba_cur = Q2(perev_truba * EM)
GNB_TOTAL = g["cur_total"] + truba + bent + kot + perev_truba_cur
print(f"  Проходка: {GNB_M:,.0f} м, переходов: {GNB_N}")
print(f"  СМР по ФЕР (расценки 25-10-001-01/-16):    {g['cur_total']:>16,.0f}")
print(f"  Труба ПЭ Ду110 (2 нитки × {GNB_M:,.0f} м × 780):  {truba:>16,.0f}")
print(f"  Бентонит ({V['bent']} т × 24 500):                {bent:>16,.0f}")
print(f"  Камеры КОТ ({V['kot']} шт × 42 000):                 {kot:>16,.0f}")
print(f"  Перевозка трубы ПЭ:                        {perev_truba_cur:>16,.0f}")
print(f"  {'ИТОГО ГНБ ПО НАШЕЙ СМЕТЕ':<42}{GNB_TOTAL:>16,.0f}")
print(f"  на 1 м проходки: {Q2(GNB_TOTAL/GNB_M):>10,.0f} ₽/м")
print(f"\n  Игорь заложил:                              {D('470000000'):>16,.0f}")
print(f"  РАЗНИЦА (Игорь − наша):                     {D('470000000')-GNB_TOTAL:>16,.0f}")
print(f"  Игорь на 1 м: {Q2(D('470000000')/GNB_M):>10,.0f} ₽/м против нашего {Q2(GNB_TOTAL/GNB_M):,.0f} ₽/м")

# ---------------- Зимник
print("\n" + "=" * 104)
print("ЗИМНИК: СКОЛЬКО ВЫХОДИТ ПО НАШЕЙ СМЕТЕ")
print("=" * 104)
z = SECS["5"]
lenta_soder = D("380000") * n(V["zim_km"]) * 2   # содержание 2 сезона
print(f"  Строительство (раздел 5, 3 позиции):      {z['cur_total']:>16,.0f}")
print(f"    надвижка снега, уплотнение, планировка")
print(f"  Содержание зимника 2 сезона:              {lenta_soder:>16,.0f}")
print(f"    (в смете НЕ заложено — это пробел)")
print(f"  Ледовые переправы (в прочих):             {D('13500000'):>16,.0f}")
print(f"  {'ИТОГО ЗИМНИК ПО НАШЕЙ СМЕТЕ':<42}{z['cur_total']+D('13500000'):>16,.0f}")
print(f"  на 1 км: {Q2((z['cur_total']+D('13500000'))/n(V['zim_km'])):>10,.0f} ₽/км")
print(f"\n  Игорь заложил:                              {D('420000000'):>16,.0f}")
print(f"  РАЗНИЦА (Игорь − наша):                     {D('420000000')-z['cur_total']-D('13500000'):>16,.0f}")
print(f"  Игорь на 1 км: {Q2(D('420000000')/n(V['zim_km'])):,.0f} ₽/км против нашего {Q2((z['cur_total']+D('13500000'))/n(V['zim_km'])):,.0f} ₽/км")

# ---------------- Кабель
print("\n" + "=" * 104)
print("КАБЕЛЬ")
print("=" * 104)
cable = next((n(x["total"]) for x in L["price_items"] if "Кабель" in x["name"]), D("0"))
cable_qty = next((n(x["qty"]) for x in L["price_items"] if "Кабель" in x["name"]), D("0"))
print(f"  Длина кабеля (с запасом): {cable_qty:,.3f} км")
print(f"  Цена: 430 000 ₽/км")
print(f"  ИТОГО: {cable:>16,.0f}")
print(f"  на 1 км трассы: {Q2(cable/n(V['l_trassa'])):,.0f} ₽")
print(f"\n  Справка по рынку: бронированный ВОК 48 волокон 350–550 тыс/км.")
print(f"  Если 48 волокон в тяжёлой броне (для ЯНАО) — реально 450–520 тыс/км.")
print(f"  При 500 тыс/км: {Q2(cable_qty*D('500000')):,.0f} (+{Q2(cable_qty*D('500000'))-cable:,.0f})")

# ---------------- Всё остальное
print("\n" + "=" * 104)
print("ВСЁ ОСТАЛЬНОЕ, КРОМЕ ГНБ И ЗИМНИКА")
print("=" * 104)
ALL_OTHER = n(S["total"]) - GNB_TOTAL - (z["cur_total"] + D("13500000"))
print(f"  Всего по смете:            {n(S['total']):>16,.0f}")
print(f"  минус ГНБ:                 {GNB_TOTAL:>16,.0f}")
print(f"  минус зимник:              {z['cur_total']+D('13500000'):>16,.0f}")
print(f"  ОСТАЛЬНОЕ:                 {ALL_OTHER:>16,.0f}")
print()
print(f"  Игорь на всё остальное:    {D('1100000000')-D('470000000')-D('420000000'):>16,.0f}")
print(f"  РАЗНИЦА:                   {ALL_OTHER-(D('1100000000')-D('470000000')-D('420000000')):>16,.0f}")

print("\n" + "=" * 104)
print("ПРОВЕРКА СЕБЕСТОИМОСТИ ИГОРЯ 1,1 МЛРД")
print("=" * 104)
IGOR = D("1100000000")
print(f"  Игорь: ГНБ 470 + зимник 420 + остальное X = 1 100")
print(f"  Значит X = 1 100 − 470 − 420 = {IGOR-D('470000000')-D('420000000'):>12,.0f} млн")
print()
print(f"  По нашей смете на остальное: {ALL_OTHER:>12,.0f}")
print(f"  Разрыв:                      {ALL_OTHER-(IGOR-D('470000000')-D('420000000')):>12,.0f}")
print(f"  То есть 'остальное' у Игоря МЕНЬШЕ нашего на "
      f"{(ALL_OTHER-(IGOR-D('470000000')-D('420000000')))/(IGOR-D('470000000')-D('420000000'))*100:.0f} %")

out = os.path.join(HERE, "_razbor.json")
def s(x): return str(x) if isinstance(x, D) else x
with open(out, "w", encoding="utf-8") as f:
    json.dump(dict(
        new_vat=s(NEW_VAT), new_no=s(NEW_NO), old_vat=s(OLD_VAT), old_no=s(OLD_NO),
        drop=s(NEW_VAT-OLD_VAT), drop_pct=s((NEW_VAT-OLD_VAT)/OLD_VAT*100),
        cost=s(COST), margin_new=s(NEW_NO-COST), margin_new_pct=s((NEW_NO-COST)/NEW_NO*100),
        secs={k: {kk: s(vv) for kk, vv in v.items()} for k, v in SECS.items()},
        sec_names=NAMES, tot_sec=s(tot_sec),
        gnb_total=s(GNB_TOTAL), gnb_smr=g["cur_total"], gnb_truba=s(truba),
        gnb_bent=s(bent), gnb_kot=s(kot), gnb_perev=s(perev_truba_cur),
        gnb_m=s(GNB_M), gnb_n=GNB_N, gnb_per_m=s(Q2(GNB_TOTAL/GNB_M)),
        igor_gnb=s(D("470000000")), igor_gnb_per_m=s(Q2(D("470000000")/GNB_M)),
        zim_smr=z["cur_total"], zim_lp=s(D("13500000")),
        zim_total=s(z["cur_total"]+D("13500000")),
        zim_soder=s(lenta_soder),
        zim_km=s(n(V["zim_km"])),
        zim_per_km=s(Q2((z["cur_total"]+D("13500000"))/n(V["zim_km"]))),
        igor_zim=s(D("420000000")),
        igor_zim_per_km=s(Q2(D("420000000")/n(V["zim_km"]))),
        cable=s(cable), cable_qty=s(cable_qty), cable_500=s(Q2(cable_qty*D("500000"))),
        all_other=s(ALL_OTHER), igor_other=s(IGOR-D("470000000")-D("420000000")),
        igor_total=s(IGOR),
        l_trassa=s(n(V["l_trassa"])),
    ), f, ensure_ascii=False, indent=2)
print(f"\nwrote {out}")

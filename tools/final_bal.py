# -*- coding: utf-8 -*-
"""Распределение «прочих» статей КП по фронтам + финальная модель для отчёта."""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
HERE = os.path.dirname(os.path.abspath(__file__))
MD = json.load(open(os.path.join(HERE, "_model.json"), encoding="utf-8"))
B = json.load(open(os.path.join(HERE, "_balance.json"), encoding="utf-8"))
M = D("1000000"); n = lambda v: D(str(v))

G_IG = n(MD["gnb"]["igor_no"]); Z_IG = n(MD["zim"]["igor_no"])
G_COST = n(MD["gnb"]["cost"]); Z_COST = n(MD["zim"]["cost"])
T_PR = n(MD["transheya"]["price"])

print("=" * 118)
print("ЧТО В КП ИДЁТ СВЕРХ СМЕТ ГАЗПРОМА — И НА КОГО ЭТО ЛОЖИТСЯ")
print("=" * 118)
# база глав 1-9 = 1091.9 млн
BASE9 = D("1091911570")
items = [("Зимнее удорожание 25 %", D("272977890")),
         ("Доставка персонала 5 %", D("54595580")),
         ("Проживание и питание 22 %", D("240220550")),
         ("Перебазировка 10 %", D("109191460"))]
print(f"База для процентов (главы 1-9): {BASE9/M:,.1f} млн\n")
print(f"{'Статья':<34}{'в КП':>14}{'ГНБ (11,8 %)':>16}{'Зимник (46,7 %)':>18}{'Остальное':>14}")
print("-" * 96)
gnb_sh = D("0.118"); zim_sh = D("0.467")
tot_g = D("0"); tot_z = D("0")
for nm, v in items:
    g = v * gnb_sh; z = v * zim_sh
    tot_g += g; tot_z += z
    print(f"{nm:<34}{v/M:>14,.1f}{g/M:>16,.1f}{z/M:>18,.1f}{(v-g-z)/M:>14,.1f}")
print("-" * 96)
print(f"{'ИТОГО':<34}{sum(v for _, v in items)/M:>14,.1f}{tot_g/M:>16,.1f}"
      f"{tot_z/M:>18,.1f}{(sum(v for _, v in items)-tot_g-tot_z)/M:>14,.1f}")

print(f"\nТо есть: если субчики кормят, поят и возят себя сами,")
print(f"то в цене ГНБ «сидит» {tot_g/M:,.1f} млн таких затрат, а в цене зимника — {tot_z/M:,.1f} млн.")
print(f"Это НЕ дополнительная надбавка: эти деньги уже внутри их цен 420 и 470.")

print("\n" + "=" * 118)
print("ПРОВЕРКА: ХВАТАЕТ ЛИ ЭТОГО, ЧТОБЫ ОБЪЯСНИТЬ ЦЕНУ")
print("=" * 118)
g_smr_gp = D("128552925")
print(f"{'':<34}{'ГНБ':>16}{'Зимник':>16}")
print("-" * 70)
print(f"{'СМР по сметам Газпрома':<34}{g_smr_gp/M:>16,.1f}{D('510129470')/M:>16,.1f}")
print(f"{'+ кормёжка, жильё, возка':<34}{tot_g/M:>16,.1f}{tot_z/M:>16,.1f}")
b1 = g_smr_gp + tot_g; b2 = D("510129470") + tot_z
print(f"{'= база':<34}{b1/M:>16,.1f}{b2/M:>16,.1f}")
print(f"{'+ маржа 30 %':<34}{b1*D('1.3')/M:>16,.1f}{b2*D('1.3')/M:>16,.1f}")
print(f"{'Должно быть':<34}{b1*D('1.3')/M:>16,.1f}{b2*D('1.3')/M:>16,.1f}")
print(f"{'Игорь просит (без НДС)':<34}{G_IG/M:>16,.1f}{Z_IG/M:>16,.1f}")
print(f"{'Разница':<34}{(G_IG-b1*D('1.3'))/M:>+16,.1f}{(Z_IG-b2*D('1.3'))/M:>+16,.1f}")

print("\n" + "=" * 118)
print("ФИНАЛ: ЧТО ОСТАЁТСЯ У ИГОРЯ")
print("=" * 118)
REV = n(B["rev_no"]); SUB = n(B["sub"]); OF = n(B["ours"]["full"]); TF = n(B["transheya"]["full"])
sub_cost = G_COST + Z_COST           # реальная себестоимость субчиков
own_cost = OF + TF                    # наш фронт по смете
mar_sub = SUB - sub_cost              # его маржа на субподряде
print(f"Выручка без НДС                          {REV:>18,.0f}")
print(f"Он платит субчикам (420+470 с НДС)        {-SUB:>18,.0f}")
print(f"  из них реальная себестоимость субчиков  {sub_cost:>18,.0f}")
print(f"  его маржа на субподряде                 {mar_sub:>18,.0f}")
print(f"Остаток на свои работы                    {REV-SUB:>18,.0f}")
print(f"  его затраты на свои работы              {own_cost:>18,.0f}")
print(f"  его маржа на своих работах              {REV-SUB-own_cost:>18,.0f}")
print("-" * 60)
prof = mar_sub + (REV - SUB - own_cost)
print(f"ВСЕГО У ИГОРЯ                             {prof:>18,.0f}")

nepr = OF * D("0.02") / D("1.02") + TF * D("0.02") / D("1.02")
loss = (OF + TF) * D("0.02")
print(f"\nМинус непредвиденные 2 % (не докажем)     {-nepr:>18,.0f}")
print(f"Минус потеря выработки 2 %                {-loss:>18,.0f}")
print(f"НОРМАЛЬНЫЙ ИСХОД                           {prof-nepr-loss:>18,.0f}")

json.dump(dict(provision=[[a, str(b)] for a, b in items],
               prov_gnb=str(tot_g), prov_zim=str(tot_z),
               base9=str(BASE9),
               check=dict(gnb_smr=str(g_smr_gp), zim_smr=str(D('510129470')),
                          gnb_fair=str(b1 * D("1.3")), zim_fair=str(b2 * D("1.3")),
                          gnb_gap=str(G_IG - b1 * D("1.3")),
                          zim_gap=str(Z_IG - b2 * D("1.3"))),
               mar_sub=str(mar_sub), mar_own=str(REV - SUB - own_cost),
               profit=str(prof), nepr=str(nepr), loss=str(loss),
               profit_normal=str(prof - nepr - loss)),
          open(os.path.join(HERE, "_final_bal.json"), "w", encoding="utf-8"),
          ensure_ascii=False, indent=2)
print(f"\nwrote _final_bal.json")

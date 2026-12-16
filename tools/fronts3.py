# -*- coding: utf-8 -*-
"""Детализация траншеи и два прочтения «наш только городок и прокладка кабеля»."""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
HERE = os.path.dirname(os.path.abspath(__file__))
D_ = json.load(open(os.path.join(HERE, "_lsr2.json"), encoding="utf-8"))
F2 = json.load(open(os.path.join(HERE, "_fronts2.json"), encoding="utf-8"))
M = D("1000000"); n = lambda v: D(str(v))
IOT = n(D_["idx"]["ot"]); IEM = n(D_["idx"]["em"]); IMAT = n(D_["idx"]["mat"])

def wt(w):
    ozp, em, zpm, mat = n(w["ozp"]), n(w["em"]), n(w["zpm"]), n(w["mat"])
    return (ozp * IOT + (em - zpm) * IEM + zpm * IOT + mat * IMAT +
            n(w["nr_sum"]) * IOT + n(w["sp_sum"]) * IOT)

print("=" * 116)
print("РАЗДЕЛ 2 «ЗЕМЛЯНЫЕ РАБОТЫ» — ИЗ ЧЕГО 264,5 МЛН")
print("=" * 116)
print(f"{'Позиция':<76}{'Сумма, ₽':>18}")
print("-" * 96)
s2 = [w for w in D_["work"] if w["section"] == "2"]
tot = D("0")
for w in s2:
    v = wt(w)
    tot += v
    print(f"{w['code']:<12} {w['name'][:74]:<76}")  # noqa
    print(f"{'':12} {w['qty']:>10} {w['unit']:<10}{v:>46,.0f}")
print("-" * 96)
print(f"{'ИТОГО СМР раздел 2':<76}{tot:>18,.0f}")
print(f"\nПлюс материалы и перевозка:")
print(f"{'  Песок':<76}{D('20880000'):>18,.0f}")
print(f"{'  Перевозка песка (ФССЦпг)':<76}{D('27834966.53'):>18,.0f}")
print(f"{'ВСЕГО ТРАНШЕЯ':<76}{tot+D('20880000')+D('27834966.53'):>18,.0f}")

# ---------------------------------------------------------------- два прочтения
earth = n(F2["earth"]); cable = n(F2["cable"]); camp = n(F2["camp"])
pnr = n(F2["pnr"]); shared = n(F2["shared"])
AVAIL = n(F2["avail"]); SUB = n(F2["sub"]); PRICE_NO = n(F2["price_no"])

def pack(parts, label):
    d = sum(parts.values(), D("0"))
    z = Q2(d * D("0.06")); np_ = Q2((d + z) * D("0.02"))
    t = d + z + np_
    return t

print("\n" + "=" * 116)
print("ДВА ПРОЧТЕНИЯ «НАШ ТОЛЬКО ГОРОДОК И ПРОКЛАДКА КАБЕЛЯ»")
print("=" * 116)

# А. Кабель — только укладка в готовую траншею (траншею роет Игорь своими колоннами №1 и №2)
A = {"кабель": cable, "городок": camp, "ПНР": pnr, "общие": shared}
ta = pack(A, "A")
print("\nВАРИАНТ А. Траншею роет Игорь своими силами (Колонна №1 и №2 из его схемы).")
print("           Мы — только городок + укладка кабеля + ПНР.")
for k, v in A.items():
    print(f"   {k:<14}{v:>18,.0f}")
print(f"   {'ИТОГО с зимним и непредвиденными':<38}{ta:>18,.0f}")
print(f"   {'Остаток от цены':<38}{AVAIL:>18,.0f}")
print(f"   {'РЕЗУЛЬТАТ':<38}{AVAIL-ta:>+18,.0f}   ({(AVAIL-ta)/M:+,.1f} млн)")

# Б. Кабель — весь фронт: траншея + постель + укладка + засыпка
B = {"траншея": earth, "кабель": cable, "городок": camp, "ПНР": pnr, "общие": shared}
tb = pack(B, "B")
print("\nВАРИАНТ Б. Прокладка кабеля = весь фронт: траншея, постель, укладка, засыпка.")
print("           Это то, что у Игоря в схеме описано как «разработка грунта, устройство")
print("           постели, укладка кабеля, обратная засыпка, сигнальная лента».")
for k, v in B.items():
    print(f"   {k:<14}{v:>18,.0f}")
print(f"   {'ИТОГО с зимним и непредвиденными':<38}{tb:>18,.0f}")
print(f"   {'Остаток от цены':<38}{AVAIL:>18,.0f}")
print(f"   {'РЕЗУЛЬТАТ':<38}{AVAIL-tb:>+18,.0f}   ({(AVAIL-tb)/M:+,.1f} млн)")

print("\n" + "=" * 116)
print("ПОЧЕМУ РАЗНИЦА 339 МЛН")
print("=" * 116)
print(f"Траншея: СМР {tot/M:,.1f} + песок {D('20880000')/M:,.1f} + перевозка песка {D('27834966.53')/M:,.1f}"
      f" = {earth/M:,.1f} млн")
print(f"Внутри траншеи самая дорогая строка — рыхление мерзлоты клин-молотом.")
print(f"Мерзлота до 1 м на 226 200 м³: это 180 тыс. машино-часов экскаватора.")

print("\n" + "=" * 116)
print("СВОДКА")
print("=" * 116)
print(f"{'Сценарий':<52}{'Нам нужно':>14}{'Есть':>14}{'Итог':>16}")
print("-" * 96)
for lbl, t in [("А. Только городок + укладка кабеля", ta),
               ("Б. Городок + траншея + кабель", tb)]:
    print(f"{lbl:<52}{t/M:>13,.1f}{AVAIL/M:>14,.1f}{(AVAIL-t)/M:>+16,.1f}")
print()
print(f"{'Если субы по нашей смете (370,8 вместо 890)':<52}")
av2 = PRICE_NO - D("370750900")
for lbl, t in [("   А. Только городок + укладка", ta), ("   Б. Городок + траншея + кабель", tb)]:
    print(f"{lbl:<52}{t/M:>13,.1f}{av2/M:>14,.1f}{(av2-t)/M:>+16,.1f}")

json.dump(dict(transheya=str(earth), transheya_smr=str(tot),
               sand=str(D("20880000")), sand_pv=str(D("27834966.53")),
               var_a=str(ta), var_b=str(tb),
               var_a_parts={k: str(v) for k, v in A.items()},
               var_b_parts={k: str(v) for k, v in B.items()},
               avail=str(AVAIL), avail_cheap_sub=str(av2),
               res_a=str(AVAIL - ta), res_b=str(AVAIL - tb)),
          open(os.path.join(HERE, "_fronts3.json"), "w", encoding="utf-8"),
          ensure_ascii=False, indent=2)
print(f"\nwrote _fronts3.json")

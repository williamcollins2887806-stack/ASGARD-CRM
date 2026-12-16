# -*- coding: utf-8 -*-
"""
Уточнение: субы сами себя обеспечивают. Значит общие затраты (доставка, охрана,
связь, перебазировка) делятся пропорционально, а не ложатся целиком на нас.
Считаю наш остаток честно.
"""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
HERE = os.path.dirname(os.path.abspath(__file__))
F = json.load(open(os.path.join(HERE, "_fronts.json"), encoding="utf-8"))
M = D("1000000")
n = lambda v: D(str(v))

PRICE_VAT = D("1630000000")
PRICE_NO = Q2(PRICE_VAT / D("1.22"))
SUB = D("890000000")
AVAIL = PRICE_NO - SUB

# базовые части из предыдущего расчёта
earth = n(F["ours"]["earth"])      # 313,2
cable = n(F["ours"]["cable"])      # 108,1
camp = n(F["ours"]["camp"])        # 95,7 (уже с проживанием/питанием на 50 чел)
pnr = n(F["ours"]["pnr"])          # 13,2
OT = {k: n(v) for k, v in F["other"].items()}

def g(kw):
    for k, v in OT.items():
        if kw.lower() in k.lower():
            return v
    raise KeyError(kw)

OUR_PEOPLE = D("50"); ALL_PEOPLE = D("97")
share = OUR_PEOPLE / ALL_PEOPLE

# общие затраты: делим по численности
dostavka = g("Доставка персонала") * share      # 21,7
svyaz = g("Связь") * share                        # 3,4
ohrana = g("Охрана") * D("0.65")                  # охрана периметра всё равно нужна
strk = g("Стройконтроль")                          # ИД и лаборатория — наша, целиком
nvos_full = g("негативное воздействие")            # плата за НВОС — по факту выбросов
razr = g("Получение разрешений")                   # разрешения — наша, целиком

# НВОС: субы сами платят за свои выбросы, нам — за свои. Делим 50/50 условно,
# но ГНБ (бентонит, шлам) — их зона, поэтому нам меньше.
nvos = nvos_full * D("0.45")

# перебазировка: наша техника — траншеекопатель, бульдозеры, катки, самосвалы.
# Установки ГНБ и зимниковую технику везут субы сами.
mob = g("Перебазировка техники") * D("0.55")

shared = dostavka + svyaz + ohrana + strk + nvos + razr
print("=" * 112)
print("ОБЩИЕ ЗАТРАТЫ — С УЧЁТОМ, ЧТО СУБЫ СЕБЯ ОБЕСПЕЧИВАЮТ")
print("=" * 112)
print(f"{'Статья':<48}{'в смете':>16}{'на нас':>16}{'кому':>22}")
print("-" * 104)
def row(nm, full, ours, who):
    print(f"{nm:<48}{full:>16,.1f}{ours:>16,.1f}{who:>22}")
row("Доставка персонала (97 чел)", g("Доставка персонала")/M, dostavka/M, "50/97 — нам")
row("Связь МЗССС", g("Связь")/M, svyaz/M, "50/97 — нам")
row("Охрана объекта и ВПС", g("Охрана")/M, ohrana/M, "65 % — нам")
row("Стройконтроль, лаборатория, ИД", g("Стройконтроль")/M, strk/M, "целиком нам")
row("Плата за НВОС", g("негативное воздействие")/M, nvos/M, "45 % — нам")
row("Разрешения", g("Получение разрешений")/M, razr/M, "целиком нам")
row("Перебазировка техники", g("Перебазировка техники")/M, mob/M, "55 % — нам")
print("-" * 104)
full_shared = (g("Доставка персонала") + g("Связь") + g("Охрана") + g("Стройконтроль") +
               g("негативное воздействие") + g("Получение разрешений") + g("Перебазировка техники"))
row("ИТОГО", full_shared/M, shared/M, "")

# проживание/питание на 50 чел уже в camp
live = n(F["live"]); food = n(F["food"])
print(f"\nПроживание 50 чел × 300 дн: {live/M:,.1f} млн")
print(f"Питание 50 чел × 300 дн:    {food/M:,.1f} млн")

DIRECT = earth + cable + camp + pnr + shared
ZIM = Q2(DIRECT * D("0.06"))
NEPR = Q2((DIRECT + ZIM) * D("0.02"))
OUR = DIRECT + ZIM + NEPR

print("\n" + "=" * 112)
print("НАША ЧАСТЬ — УТОЧНЁННО")
print("=" * 112)
print(f"{'Траншея (рыхление, проходка, песок, засыпка, уплотнение)':<58}{earth:>18,.0f}")
print(f"{'Кабель, муфты, КИП, лента, вводы, кроссы':<58}{cable:>18,.0f}")
print(f"{'Городок ВЗиС + проживание + питание (50 чел)':<58}{camp:>18,.0f}")
print(f"{'ПНР (измерения + комплексное опробование)':<58}{pnr:>18,.0f}")
print(f"{'Общие (с учётом деления с субами)':<58}{shared:>18,.0f}")
print("-" * 76)
print(f"{'ПРЯМЫЕ':<58}{DIRECT:>18,.0f}")
print(f"{'Зимнее удорожание 6 %':<58}{ZIM:>18,.0f}")
print(f"{'Непредвиденные 2 %':<58}{NEPR:>18,.0f}")
print(f"{'НАША ЧАСТЬ ВСЕГО':<58}{OUR:>18,.0f}")

print("\n" + "=" * 112)
print("ИТОГ")
print("=" * 112)
print(f"{'Цена с НДС (согласована)':<48}{PRICE_VAT:>18,.0f}")
print(f"{'Цена без НДС':<48}{PRICE_NO:>18,.0f}")
print(f"{'Субподрядчикам (ГНБ + зимник + рекультивация)':<48}{SUB:>18,.0f}")
print(f"{'Остаётся на наши работы':<48}{AVAIL:>18,.0f}")
print(f"{'Нам нужно':<48}{OUR:>18,.0f}")
r = AVAIL - OUR
print(f"{'РЕЗУЛЬТАТ':<48}{r:>18,.0f}")
print(f"{'в % к остатку':<48}{r/AVAIL*100:>17,.1f} %")

# сколько нужно, чтобы выйти в ноль
print("\n" + "=" * 112)
print("ЧТО ДОЛЖНО ИЗМЕНИТЬСЯ, ЧТОБЫ ВЫЙТИ В НОЛЬ")
print("=" * 112)
gap = OUR - AVAIL
print(f"Дефицит: {gap/M:,.1f} млн ₽\n")
print(f"Вариант А. Сбить цену субподряда до нашей сметы:")
print(f"  370,8 млн вместо 890 → остаток {PRICE_NO - D('370750900'):,.0f} ₽")
print(f"  Результат: {PRICE_NO - D('370750900') - OUR:>+,.0f} ₽  "
      f"({(PRICE_NO - D('370750900') - OUR)/M:+,.1f} млн)")
print(f"\nВариант Б. Оставить 890, но поднять цену с заказчиком:")
need_price = (SUB + OUR) * D("1.22")
print(f"  Нужно {(SUB+OUR):,.0f} без НДС = {need_price:,.0f} с НДС")
print(f"  Сейчас согласовано 1 630 000 000 — не хватает "
      f"{(need_price - PRICE_VAT)/M:,.1f} млн с НДС")
print(f"\nВариант В. 890 субподряд, но Асгард НЕ забирает 100 млн:")
avail2 = D("1857341590.16") - SUB   # цена из КП без НДС
print(f"  Остаток {avail2:,.0f} ₽, результат {avail2 - OUR:>+,.0f} ₽  "
      f"({(avail2 - OUR)/M:+,.1f} млн)")
print(f"\nВариант Г. Комбинация: субы 890 + цена КП (2 266 с НДС) + Асгард 100:")
avail3 = avail2 - D("100000000")
print(f"  Остаток {avail3:,.0f} ₽, результат {avail3 - OUR:>+,.0f} ₽  "
      f"({(avail3 - OUR)/M:+,.1f} млн)")

# чувствительность к нашим затратам
print("\n" + "=" * 112)
print("ЧУВСТВИТЕЛЬНОСТЬ (субы 890, цена 1,63 с НДС)")
print("=" * 112)
print(f"{'Наши затраты':<32}{'Нужно, млн':>14}{'Остаток, млн':>16}{'Итог, млн':>14}")
print("-" * 76)
for k, lbl in [(D("0.85"), "−15 % (оптимистично)"), (D("1"), "как в смете"),
               (D("1.15"), "+15 %"), (D("1.3"), "+30 % (ЯНАО зимой)")]:
    need = Q2(OUR * k)
    print(f"{lbl:<32}{need/M:>14,.1f}{AVAIL/M:>16,.1f}{(AVAIL-need)/M:>+14,.1f}")

json.dump(dict(
    price_vat=str(PRICE_VAT), price_no=str(PRICE_NO), sub=str(SUB),
    avail=str(AVAIL), ours=str(OUR), result=str(r),
    direct=str(DIRECT), zim=str(ZIM), nepr=str(NEPR),
    earth=str(earth), cable=str(cable), camp=str(camp), pnr=str(pnr), shared=str(shared),
    shared_parts=dict(dostavka=str(dostavka), svyaz=str(svyaz), ohrana=str(ohrana),
                      strk=str(strk), nvos=str(nvos), razr=str(razr), mob=str(mob),
                      full=str(full_shared)),
    live=str(live), food=str(food),
    sub_est=str(D("370750900")), gap=str(gap),
    need_price_vat=str(need_price),
), open(os.path.join(HERE, "_fronts2.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
print(f"\nwrote {os.path.join(HERE, '_fronts2.json')}")

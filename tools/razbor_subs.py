# -*- coding: utf-8 -*-
"""
Новая структура: Асгард (генподрядчик) → Бикар/Игорь (субподрядчик) →
два субподрядчика 2-го уровня: ГНБ (470 млн) и зимник (420 млн).

Считаем:
1. Что остаётся Игорю после оплаты двух субов.
2. Вариант А: субы сами себя обеспечивают (свой лагерь, питание, техника).
3. Вариант Б: Игорь селит и кормит их у себя.
4. Справедлива ли цена субов (их себестоимость + мобилизация + лагерь + прибыль).
"""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)

HERE = os.path.dirname(os.path.abspath(__file__))
R = json.load(open(os.path.join(HERE, "_razbor2.json"), encoding="utf-8"))
L = json.load(open(os.path.join(HERE, "_lsr2.json"), encoding="utf-8"))
n = lambda v: D(str(v))

NEW_VAT, NEW_NO = n(R["new_vat"]), n(R["new_no"])
OUR_DELTA = D("100000000")
BIKAR = NEW_NO - OUR_DELTA
GNB_SUB = D("470000000")
ZIM_SUB = D("420000000")
SUBS = GNB_SUB + ZIM_SUB
BIKAR_LEFT = BIKAR - SUBS

print("=" * 104)
print("НОВАЯ СТРУКТУРА СДЕЛКИ")
print("=" * 104)
print(f"  Газпроминвест → Асгард (генподрядчик)              {NEW_NO:>16,.0f} без НДС")
print(f"  Асгард → Бикар: цена минус наша дельта             {BIKAR:>16,.0f}")
print(f"    наша дельта (наша выручка)                      {OUR_DELTA:>16,.0f}")
print(f"  Бикар платит субподрядчикам 2-го уровня:")
print(f"    ГНБ                                            {GNB_SUB:>16,.0f}")
print(f"    зимник                                         {ZIM_SUB:>16,.0f}")
print(f"    ИТОГО субам                                    {SUBS:>16,.0f}")
print(f"  ОСТАЁТСЯ БИКАРУ на всё остальное                 {BIKAR_LEFT:>16,.0f}")
print()
print(f"  Доля двух субов в выручке Бикара: {(SUBS/BIKAR*100):>5.1f} %")

print("\n" + "=" * 104)
print("ЧТО ДОЛЖЕН СДЕЛАТЬ БИКАР ЗА ОСТАВШИЕСЯ ДЕНЬГИ")
print("=" * 104)
# разложение нашего "остального" 963 млн
ITEMS = [
    ("Земляные работы: траншея 145 км (раздел 2)", D("264525961")),
    ("Рекультивация 86,5 га (раздел 1)", D("111966272")),
    ("Прокладка кабеля, муфты, КИП, вводы (раздел 3)", D("27345398")),
    ("Кабель ВОК 160,18 км", n(R["cable"])),
    ("Перевозка грузов 63 тыс. т", n(R["perevoz"])),
    ("Проживание, питание, доставка людей (97 чел)", D("152580000")),
    ("Обустройство ВЗиС (сети, площадки) + блок-контейнеры", D("38000000") + D("745340")),
    ("Перебазировка техники 89 ед.", D("52000000")),
    ("Охрана, связь, стройконтроль, разрешения", D("56200000")),
    ("ПНР: комплексное опробование", D("9500000")),
    ("Зимнее удорожание 6 %", n(R["zim_udor"])),
    ("Непредвиденные 2 %", n(R["nepr"])),
]
MY_OTHER = sum((v for _, v in ITEMS), D("0"))
print(f"{'Статья':<52}{'Моя смета':>18}")
print("-" * 70)
for name, v in ITEMS:
    print(f"{name:<52}{v:>18,.0f}")
print("-" * 70)
print(f"{'ИТОГО':<52}{MY_OTHER:>18,.0f}")

# --- КОРРЕКТИРОВКА: зимнее удорожание в смете считано от (СМР + перевозки).
# Но СМР включают разделы 4 (ГНБ) и 5 (зимник), которые у субов.
# Значит из базы удорожания надо вычесть стоимость этих разделов.
print("\n  КОРРЕКТИРОВКА: зимнее удорожание в смете считано от (СМР + перевозки).")
print("  Но разделы 4 (ГНБ) и 5 (зимник) у субов — их удорожание в цене субов.")
SMR_T = D("570752046")     # из сметы
SEC4 = D("139321177")      # ГНБ (раздел 4)
SEC5 = D("23185284")       # зимник (раздел 5)
base_zim_full = SMR_T + n(R["perevoz"])
base_zim_igor = base_zim_full - SEC4 - SEC5
zim_correct = Q2(base_zim_igor * D("0.060"))
OLD_ZIM = n(R["zim_udor"])
print(f"\n  База удорожания по смете:                  {base_zim_full:>16,.0f}")
print(f"  минус ГНБ (раздел 4):                      {-SEC4:>16,.0f}")
print(f"  минус зимник (раздел 5):                   {-SEC5:>16,.0f}")
print(f"  База удорожания скоупа Бикара:             {base_zim_igor:>16,.0f}")
print(f"\n  Зимнее удорожание по смете (6 %):          {OLD_ZIM:>16,.0f}")
print(f"  Зимнее удорожание скоупа Бикара (6 %):     {zim_correct:>16,.0f}")
print(f"  Разница (уходит в цену субов):             {OLD_ZIM-zim_correct:>16,.0f}")

# непредвиденные пересчитываем от скорректированной базы
nepr_base_igor = (SMR_T - SEC4 - SEC5) + n(R["perevoz"]) + n(R["price"]) \
                 + n(R["other"]) + n(R["pnr"]) + zim_correct
nepr_correct = Q2(nepr_base_igor * D("0.02"))
OLD_NEPR = n(R["nepr"])
print(f"\n  Непредвиденные по смете (2 %):             {OLD_NEPR:>16,.0f}")
print(f"  Непредвиденные скоупа Бикара (2 %):        {nepr_correct:>16,.0f}")
print(f"  Разница:                                   {OLD_NEPR-nepr_correct:>16,.0f}")

MY_OTHER_CORRECT = MY_OTHER - OLD_ZIM - OLD_NEPR + zim_correct + nepr_correct
print(f"\n  ИТОГО скоуп Бикара (корректно):            {MY_OTHER_CORRECT:>16,.0f}")
print(f"  Было (с накладными от всей сметы):         {MY_OTHER:>16,.0f}")
print(f"  Разница:                                   {MY_OTHER-MY_OTHER_CORRECT:>16,.0f}")
MY_OTHER = MY_OTHER_CORRECT
ITEMS = [(a, b) for a, b in ITEMS if "Зимнее" not in a and "Непредвиденные" not in a]
ITEMS.append(("Зимнее удорожание 6 % (только скоуп Бикара)", zim_correct))
ITEMS.append(("Непредвиденные 2 % (только скоуп Бикара)", nepr_correct))
print(f"\n  У Бикара есть:   {BIKAR_LEFT:>18,.0f}")
print(f"  Нужно:           {MY_OTHER:>18,.0f}")
print(f"  РАЗРЫВ:          {MY_OTHER-BIKAR_LEFT:>18,.0f}  (не хватает {(MY_OTHER-BIKAR_LEFT)/MY_OTHER*100:.0f} %)")

print("\n" + "=" * 104)
print("ВАРИАНТ А: субы сами себя обеспечивают")
print("=" * 104)
print("  Их люди НЕ живут в лагере Игоря, техника своя, ГСМ свой.")
print("  Значит из моей сметы можно убрать часть, которая относилась к ним:\n")
# кто сколько людей
PEOPLE_TOTAL = 97
PEOPLE_GNB = 18     # 3 установки ГНБ × бригада 6
PEOPLE_ZIM = 35     # 8 бульдозеров в 2 смены + водители + механики
PEOPLE_IGOR = PEOPLE_TOTAL - PEOPLE_GNB - PEOPLE_ZIM
print(f"  Люди по ПОС: всего {PEOPLE_TOTAL} чел")
print(f"    ГНБ-суб:     {PEOPLE_GNB} чел")
print(f"    зимник-суб:  {PEOPLE_ZIM} чел")
print(f"    свои Игоря:  {PEOPLE_IGOR} чел")

LIVE_RATE, FOOD_RATE = D("2300"), D("1500")
DAYS = D("300")
live_all = D(PEOPLE_TOTAL) * DAYS * (LIVE_RATE + FOOD_RATE)
live_igor = D(PEOPLE_IGOR) * DAYS * (LIVE_RATE + FOOD_RATE)
save_live = live_all - live_igor
print(f"\n  Проживание+питание всех {PEOPLE_TOTAL} чел:      {live_all:>16,.0f}")
print(f"  Только своих {PEOPLE_IGOR} чел:                  {live_igor:>16,.0f}")
print(f"  ЭКОНОМИЯ (субы кормят сами):                {save_live:>16,.0f}")

# перевозки: если зимник-суб делает дорогу, он же может возить
save_transport = n(R["perevoz"])
# перебазировка: техника субов едет за их счёт
save_pereb = D("52000000") * D("0.55")   # 55 % парка — техника субов
print(f"  Перевозки (если зимник-суб возит):          {save_transport:>16,.0f}")
print(f"  Перебазировка техники субов (55 %):         {save_pereb:>16,.0f}")

OTHER_A = MY_OTHER - save_live - save_transport - save_pereb
print(f"\n  Скоуп Игоря в варианте А:                   {OTHER_A:>16,.0f}")
print(f"  У него есть:                                {BIKAR_LEFT:>16,.0f}")
gap_a = OTHER_A - BIKAR_LEFT
print(f"  РАЗРЫВ А:                                   {gap_a:>16,.0f}  "
      f"({'дефицит' if gap_a > 0 else 'профицит'})")

print("\n" + "=" * 104)
print("ВАРИАНТ Б: Игорь селит и кормит субов у себя")
print("=" * 104)
sub_people = PEOPLE_GNB + PEOPLE_ZIM
extra_live = D(sub_people) * DAYS * (LIVE_RATE + FOOD_RATE)
print(f"  Дополнительно на {sub_people} чел субов:            {extra_live:>16,.0f}")
OTHER_B = OTHER_A + extra_live
print(f"  Скоуп Игоря в варианте Б:                   {OTHER_B:>16,.0f}")
print(f"  У него есть:                                {BIKAR_LEFT:>16,.0f}")
gap_b = OTHER_B - BIKAR_LEFT
print(f"  РАЗРЫВ Б:                                   {gap_b:>16,.0f}  "
      f"({'дефицит' if gap_b > 0 else 'профицит'})")
print(f"\n  Разница между вариантами: {extra_live:,.0f} руб")
print(f"  То есть если Игорь селит субов, он теряет ещё {extra_live/1000000:.1f} млн,")
print(f"  ЕСЛИ в договоре с субами это не учтено.")

print("\n" + "=" * 104)
print("СПРАВЕДЛИВЫ ЛИ 470 МЛН ЗА ГНБ И 420 МЛН ЗА ЗИМНИК?")
print("=" * 104)
print("  Считаем, сколько ДОЛЖЕН стоить субподряд с его прибылью:\n")

# --- ГНБ суб
gnb_cost = n(R["gnb_mine"])          # моя смета: СМР + труба + бентонит + КОТ + монтаж
gnb_mobil = D("25000000")            # мобилизация 3 установок ГНБ из Тюмени в Ямал
gnb_camp = live_all * D(PEOPLE_GNB) / D(PEOPLE_TOTAL)   # лагерь для своих
gnb_profit = Q2((gnb_cost + gnb_mobil + gnb_camp) * D("0.18"))
gnb_fair = gnb_cost + gnb_mobil + gnb_camp + gnb_profit
print(f"  ГНБ:")
print(f"    Себестоимость работ (моя смета)            {gnb_cost:>16,.0f}")
print(f"    Мобилизация 3 установок                    {gnb_mobil:>16,.0f}")
print(f"    Лагерь и питание 18 чел                    {gnb_camp:>16,.0f}")
print(f"    Прибыль 18 %                               {gnb_profit:>16,.0f}")
print(f"    СПРАВЕДЛИВАЯ ЦЕНА СУБА                     {gnb_fair:>16,.0f}")
print(f"    Игорь платит                               {GNB_SUB:>16,.0f}")
print(f"    НАЦЕНКА СУБА                               {GNB_SUB/gnb_fair:>16.1f}×")

# --- зимник суб (2 сезона!)
zim_one = n(R["zim_mine"])           # один сезон: строительство + содержание + переправы
zim_two = zim_one * D("0.7") + zim_one * D("0.4")   # 70 % первый сезон + 40 % второй (30 % работ)
zim_mobil = D("30000000")            # мобилизация 10 бульдозеров + грейдеры
zim_camp = live_all * D(PEOPLE_ZIM) / D(PEOPLE_TOTAL)
zim_profit = Q2((zim_two + zim_mobil + zim_camp) * D("0.18"))
zim_fair = zim_two + zim_mobil + zim_camp + zim_profit
print(f"\n  Зимник (2 сезона по ПОС: янв-май 2027 = 70 %, янв-апр 2028 = 30 %):")
print(f"    Себестоимость 1 сезона (моя смета)        {zim_one:>16,.0f}")
print(f"    Оба сезона (70 % + 40 % от базы)         {zim_two:>16,.0f}")
print(f"    Мобилизация 10 бульдозеров                 {zim_mobil:>16,.0f}")
print(f"    Лагерь и питание 35 чел                    {zim_camp:>16,.0f}")
print(f"    Прибыль 18 %                               {zim_profit:>16,.0f}")
print(f"    СПРАВЕДЛИВАЯ ЦЕНА СУБА                     {zim_fair:>16,.0f}")
print(f"    Игорь платит                               {ZIM_SUB:>16,.0f}")
print(f"    НАЦЕНКА СУБА                               {ZIM_SUB/zim_fair:>16.1f}×")

print(f"\n  Обе цены завышены. ГНБ в {GNB_SUB/gnb_fair:.1f} раза, зимник в {ZIM_SUB/zim_fair:.1f} раза.")
print(f"  Переплата: ГНБ {GNB_SUB-gnb_fair:,.0f}, зимник {ZIM_SUB-zim_fair:,.0f}")
print(f"  ИТОГО переплата Бикара субам: {GNB_SUB-gnb_fair+ZIM_SUB-zim_fair:,.0f}")

print("\n" + "=" * 104)
print("ИТОГ: ХВАТИТ ЛИ БИКАРУ ДЕНЕГ")
print("=" * 104)
print(f"{'':<50}{'Вариант А':>22}{'Вариант Б':>22}")
print("-" * 94)
rows = [
    ("Бикар получает (после нашего 100 млн)", BIKAR, BIKAR),
    ("Платит двум субам", SUBS, SUBS),
    ("Остаётся", BIKAR_LEFT, BIKAR_LEFT),
    ("Нужно на свой скоуп", OTHER_A, OTHER_B),
    ("РАЗРЫВ", gap_a, gap_b),
]
for name, a, b in rows:
    print(f"{name:<50}{a:>22,.0f}{b:>22,.0f}")
print("-" * 94)
print(f"\n  В ОБОИХ вариантах дефицит. Игорь не укладывается в 1,1 млрд")
print(f"  при цене субов 470 + 420.")

out = os.path.join(HERE, "_razbor3.json")
def s(x): return str(x) if isinstance(x, D) else x
with open(out, "w", encoding="utf-8") as f:
    json.dump(dict(
        new_vat=s(NEW_VAT), new_no=s(NEW_NO), our_delta=s(OUR_DELTA),
        bikar=s(BIKAR), gnb_sub=s(GNB_SUB), zim_sub=s(ZIM_SUB), subs=s(SUBS),
        bikar_left=s(BIKAR_LEFT),
        items=[[a, s(b)] for a, b in ITEMS], my_other=s(MY_OTHER),
        people=dict(total=PEOPLE_TOTAL, gnb=PEOPLE_GNB, zim=PEOPLE_ZIM, igor=PEOPLE_IGOR),
        live_all=s(live_all), live_igor=s(live_igor), save_live=s(save_live),
        save_transport=s(save_transport), save_pereb=s(save_pereb),
        other_a=s(OTHER_A), gap_a=s(gap_a), gap_b=s(gap_b),
        extra_live=s(extra_live), other_b=s(OTHER_B),
        gnb_fair=s(gnb_fair), gnb_cost=s(gnb_cost), gnb_mobil=s(gnb_mobil),
        gnb_camp=s(gnb_camp), gnb_profit=s(gnb_profit), gnb_ratio=s(GNB_SUB/gnb_fair),
        zim_fair=s(zim_fair), zim_one=s(zim_one), zim_two=s(zim_two),
        zim_mobil=s(zim_mobil), zim_camp=s(zim_camp), zim_profit=s(zim_profit),
        zim_ratio=s(ZIM_SUB/zim_fair),
        overpay=s(GNB_SUB-gnb_fair+ZIM_SUB-zim_fair),
        overpay_gnb=s(GNB_SUB-gnb_fair), overpay_zim=s(ZIM_SUB-zim_fair),
    ), f, ensure_ascii=False, indent=2)
print(f"\nwrote {out}")

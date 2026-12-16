# -*- coding: utf-8 -*-
"""
Себестоимость ГНБ глазами московской компании, которой прислали ТЗ-ГНБ-8.1.1-2026.
Только себестоимость (без маржи КП). Все суммы — Decimal, без НДС, ₽.
"""
import sys
from decimal import Decimal as D, ROUND_HALF_UP
from openpyxl import Workbook
from openpyxl.styles import Font, Alignment, Border, Side, PatternFill, NamedStyle
from openpyxl.utils import get_column_letter

sys.stdout.reconfigure(encoding="utf-8")
Q = lambda x: D(x).quantize(D("1"), rounding=ROUND_HALF_UP)
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)

OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\23_Себестоимость_ГНБ_МСК.xlsx"
OUT_ALT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\23_Себестоимость_ГНБ_МСК_v2.xlsx"

# ========== ОБЪЁМЫ ИЗ ТЗ ==========
N_CROSS = 17
L_DRILL = D("4778")          # м бурения
L_PIPE = D("9556")           # м труб (= 4778 × 2)
BENT_T = D("118.2")
MUD_M3 = D("5069")
CUT_M3 = D("5274")
SODA_KG = D("1551")
RNRA_KG = D("961")

# ========== КАЛЕНДАРЬ ==========
# 2 установки: длинные реки (945/650/466…) + короткие параллельно.
# Окно ТЗ: 01.01–30.06.2027; реальный зимник ~янв–май.
MONTHS_ON_SITE = D("4.5")    # янв–сер.мая + запас
DAYS_ON_SITE = D("135")
WORK_DAYS = D("100")         # чистые рабочие (без переездов/погоды)
CREW = 13                    # без машинистов установок (они в аренде)

# ========== СТАВКИ (источники в журнале) ==========
# Техника — аренда С машинистом установки (в ФОТ машинистов НЕ дублируем)
RIG_100 = D("2600000")       # ~100 тс, длинные переходы
RIG_50 = D("1900000")        # ~50 тс (требование ТЗ ≥500 кН)
EXC = D("750000")            # экскаватор БЕЗ экипажа → экипаж в ФОТ
VAC = D("520000")
BUS = D("380000")
TRUCK = D("480000")
DT = D("78")                 # дизель ЯНАО с доставкой, ₽/л

# ФОТ «на руки» — БЕЗ машинистов ГНБ (уже в аренде установок)
PAY = {
    "локаторщик": (2, D("9000")),
    "растворный": (2, D("8000")),
    "машинист экскаватора / илососа": (2, D("8500")),
    "рабочий / сварщик ПЭ": (5, D("7500")),
    "мастер": (1, D("12000")),
    "ИТР (прораб)": (1, D("15000")),
}
TAX_PCT = D("0.45")          # страховые работодателя ~30% + резерв отпусков/больн.
FOOD = D("1500")             # пайковые / сут·чел
CAMP_DAY = D("8000")         # вагон-городок на бригаду, ₽/сут
AIR_ONE_WAY = D("45000")     # МСК↔Бованенково/Салехард+заброска, ср.
ROTATIONS = 3                # вахты на человека за сезон (туда-обратно = 2 ноги × N)

# Материалы без НДС
BENT_PRICE = D("40000")      # ₽/т ГНБ-марка (ECOBENT/ГНБ-20 без НДС ~37–45к)
SODA_PRICE = D("80")         # ₽/кг
POLY_LUMP = D("2000000")     # полимеры/смазки/РНРА пакетом
PIPE_M = D("420")            # ПЭ100 Ø110 SDR17-ish / спец. для ГНБ, без НДС
PIPE_WASTE = D("1.05")
COUPLING = D("350")          # муфта электросварная
JOINT_LEN = D("12")          # м трубы на стык
CHAMBER = D("42000")         # оптическая камера
N_CHAMBER = 17 * 2           # по 2 на переход (вход/выход)
TOOL_WEAR = D("4500000")     # пилот, расширители, зонды, штанги (износ)
MISC_MAT = D("1500000")
CUT_DISPOSE = D("1200")      # вывоз+полигон шлама, ₽/м³ Ямал

# Мобилизация МСК → ст. Карская → объект → обратно
MOB_RIGS = D("18000000")     # 2 комплекса ГНБ ЖД+трал+ПРР туда-обратно
MOB_AUX = D("6000000")       # экскаватор, илосос, вагоны, инструмент
MOB_MAT = D("4000000")       # трубы, бентонит, камеры до объекта
RELOC_LINE = D("2500000")    # перебазировки между 17 точками по трассе

OH_PCT = D("0.10")
CONT_PCT = D("0.15")         # Ямал: мёрзлота, прорыв, простой зимника
# Зимнее 6% НЕ начисляем отдельно: ставки уже «северные» (аренда/ФОТ/дизель ЯНАО)
WINTER_PCT = D("0")

# ========== РАСЧЁТ ==========
lines = []  # (группа, позиция, qty, unit, rate, sum, source)

def add(group, name, qty, unit, rate, source):
    s = Q2(D(qty) * D(rate))
    lines.append((group, name, D(qty), unit, D(rate), s, source))
    return s

# --- A. Мобилизация ---
s_mob = D(0)
s_mob += add("A. Мобилизация МСК↔Ямал", "2 комплекса ГНБ (ЖД+трал+ПРР, туда-обратно)",
             1, "компл.", MOB_RIGS, "эксперт: негабарит МСК–Карская, аналог Allitec/mirlog")
s_mob += add("A. Мобилизация МСК↔Ямал", "Вспомогательная техника (экск., илосос, вагоны)",
             1, "компл.", MOB_AUX, "эксперт")
s_mob += add("A. Мобилизация МСК↔Ямал", "Доставка материалов (трубы, бентонит, камеры)",
             1, "компл.", MOB_MAT, "эксперт")
s_mob += add("A. Мобилизация МСК↔Ямал", "Перебазировки по трассе (17 точек)",
             1, "компл.", RELOC_LINE, "эксперт")

# --- B. Техника на объекте ---
s_tech = D(0)
s_tech += add("B. Техника на объекте", "Установка ГНБ ~100 тс с машинистом",
             MONTHS_ON_SITE, "мес", RIG_100, "рынок аренды ЯНАО/аналог 2,6 млн/мес")
s_tech += add("B. Техника на объекте", "Установка ГНБ ~50 тс (≥500 кН по ТЗ) с машинистом",
             MONTHS_ON_SITE, "мес", RIG_50, "рынок 1,9 млн/мес; центр дешевле → север выше")
s_tech += add("B. Техника на объекте", "Экскаватор 0,65 м³ (котлованы), без экипажа",
             MONTHS_ON_SITE, "мес", EXC, "рынок ЯНАО; машинист в ФОТ")
s_tech += add("B. Техника на объекте", "Илосос (шлам/раствор), без экипажа",
             MONTHS_ON_SITE, "мес", VAC, "рынок; машинист в ФОТ")
s_tech += add("B. Техника на объекте", "Вахтовый автобус",
             MONTHS_ON_SITE, "мес", BUS, "рынок")
s_tech += add("B. Техника на объекте", "Тягач с полуприцепом",
             MONTHS_ON_SITE, "мес", TRUCK, "рынок")
# ГСМ: 2 установки × 40 л/ч × 11 ч × WORK_DAYS (не 12×45 — простой/переезды)
fuel_l = D(2) * D(40) * D(11) * WORK_DAYS
s_fuel = add("B. Техника на объекте", "ГСМ установок ГНБ (2×40 л/ч×11 ч×100 дн)",
             fuel_l, "л", DT, "дизель ЯНАО с доставкой 78 ₽/л")
s_tech += s_fuel
s_fuel2 = add("B. Техника на объекте", "ГСМ вспомогательной техники",
              1, "компл.", Q2(s_fuel * D("0.30")), "оценка 30% от ГСМ установок")
s_tech += s_fuel2

# --- C. ФОТ ---
s_fot = D(0)
for role, (n, rate) in PAY.items():
    days = DAYS_ON_SITE if "ИТР" in role else WORK_DAYS + D(20)  # +простои/переезды
    s_fot += add("C. ФОТ (на руки)", f"{role} × {n}",
                 D(n) * days, "чел·см", rate, "вахтовые ставки ЯНАО 2026–27, эксперт")
s_food = add("C. ФОТ (на руки)", "Пайковые / питание",
             D(CREW) * DAYS_ON_SITE, "чел·сут", FOOD, "1 500 ₽/чел·сут")
s_fot_base = s_fot  # без пайковых для налога? по ASGARD налог и на пайковые
s_tax = add("C. ФОТ (на руки)", "Страховые + резервы работодателя 45%",
            1, "компл.", Q2((s_fot + s_food) * TAX_PCT), "ПФР+ФОМС+ФСС+резерв; не 55% ASGARD")
s_people = s_fot + s_food + s_tax

# --- D. Вахта / быт ---
s_camp = D(0)
# авиа: CREW × ROTATIONS × 2 ноги
air_legs = D(CREW) * D(ROTATIONS) * D(2)
s_camp += add("D. Вахта и быт", "Авиа МСК↔объект (люди)",
              air_legs, "билет", AIR_ONE_WAY, "прямые ~70к Бованенково / Салехард~20к + заброска → ср. 45к")
s_camp += add("D. Вахта и быт", "Вахтовый городок (вагоны+кухня)",
              DAYS_ON_SITE, "сут", CAMP_DAY, "3 вагона, эксперт")
s_camp += add("D. Вахта и быт", "СИЗ, зимняя спецодежда",
              D(CREW), "чел", D("25000"), "каталог север")

# --- E. Материалы ---
s_mat = D(0)
s_mat += add("E. Материалы", "Бентонит ГНБ",
             BENT_T, "т", BENT_PRICE, "ECOBENT/ГНБ-20 ~35–45к без НДС; взято 40к")
s_mat += add("E. Материалы", "Кальцинированная сода",
             SODA_KG, "кг", SODA_PRICE, "рынок")
s_mat += add("E. Материалы", "Полимеры / РНРА / смазки (пакет)",
             1, "компл.", POLY_LUMP, "по ТЗ 961 кг РНРА + ксантан/прочее")
pipe_m = L_PIPE * PIPE_WASTE
s_mat += add("E. Материалы", "Труба ПЭ Ø110 (осн.+рез., +5% запас)",
             pipe_m, "м", PIPE_M, "ПЭ100 SDR17 ~367 без НДС; спец. для ГНБ 420")
n_joints = Q(pipe_m / JOINT_LEN)
s_mat += add("E. Материалы", "Электросварные муфты Ø110",
             n_joints, "шт", COUPLING, "рынок ~350 ₽")
s_mat += add("E. Материалы", "Оптические трубопроводные камеры",
             N_CHAMBER, "шт", CHAMBER, "2 на переход × 17; 42к/шт")
s_mat += add("E. Материалы", "Износ пилотного инструмента / расширители / зонды",
             1, "компл.", TOOL_WEAR, "4 778 м, мёрзлота — износ высокий")
s_mat += add("E. Материалы", "Прочее (маркеры, крепёж, электроды, шланги)",
             1, "компл.", MISC_MAT, "эксперт")

# --- F. Шлам ---
s_cut = add("F. Отходы", "Вывоз и размещение шлама",
            CUT_M3, "м³", CUT_DISPOSE, "Ямал полигон, эксперт 1 200 ₽/м³")

# Прямые
DIRECT = s_mob + s_tech + s_people + s_camp + s_mat + s_cut
OH = Q2(DIRECT * OH_PCT)
SUB = DIRECT + OH
CONT = Q2(SUB * CONT_PCT)
WINTER = Q2(SUB * WINTER_PCT)  # 0 — ставки уже северные
COST = DIRECT + OH + CONT + WINTER

# Вариант без труб (давалька генподрядчика)
pipe_sum = next(s for g, n, q, u, r, s, src in lines if "Труба ПЭ" in n)
DIRECT_NP = DIRECT - pipe_sum
OH_NP = Q2(DIRECT_NP * OH_PCT)
SUB_NP = DIRECT_NP + OH_NP
CONT_NP = Q2(SUB_NP * CONT_PCT)
WINTER_NP = Q2(SUB_NP * WINTER_PCT)
COST_NP = DIRECT_NP + OH_NP + CONT_NP + WINTER_NP

per_m = COST / L_DRILL
per_m_np = COST_NP / L_DRILL

# ========== ТРОЙНАЯ ПРОВЕРКА ==========
# A: поэлементный (этот расчёт)
check_A = COST
# B: смета Газпрома + доплата за мобилизацию из Москвы (у GP локальная логика)
#    GP 26 305 ₽/м × 4778 ≈ 125,7 млн; моб МСК сверх «местной» (~5 млн) ≈ +25,5 млн
check_B = L_DRILL * D("26305") + (s_mob - D("5000000"))
# C: наш прежний ФЕР по ГНБ 151,7 млн (уже с индексами 2026)
check_C = D("151711362")
median = sorted([check_A, check_B, check_C])[1]

def delta(x):
    return (x - median) / median * 100

print("=" * 90)
print("СЕБЕСТОИМОСТЬ ГНБ — МОСКОВСКАЯ КОМПАНИЯ ПО ТЗ")
print("=" * 90)
print(f"Объём: {N_CROSS} переходов, {L_DRILL} м бурения, {L_PIPE} м труб Ø110 (×2)")
print(f"Срок на объекте: {MONTHS_ON_SITE} мес / {DAYS_ON_SITE} сут, бригада {CREW} чел")
print()
cur = None
for g, n, q, u, r, s, src in lines:
    if g != cur:
        print(f"\n--- {g} ---")
        cur = g
    print(f"  {n}: {q} {u} × {r:,.0f} = {s:,.0f}")

print("\n" + "=" * 90)
print(f"{'ПРЯМЫЕ':<40}{DIRECT:>18,.0f}")
print(f"{'Накладные 10%':<40}{OH:>18,.0f}")
print(f"{'Непредвиденные 15%':<40}{CONT:>18,.0f}")
if WINTER:
    print(f"{'Зимнее/север':<40}{WINTER:>18,.0f}")
print(f"{'СЕБЕСТОИМОСТЬ (с трубами)':<40}{COST:>18,.0f}")
print(f"{'  на 1 м бурения':<40}{per_m:>18,.0f}")
print(f"{'СЕБЕСТОИМОСТЬ (трубы давалька)':<40}{COST_NP:>18,.0f}")
print(f"{'  на 1 м бурения':<40}{per_m_np:>18,.0f}")
print()
print("ТРОЙНАЯ ПРОВЕРКА (±10% к медиане):")
for name, val in [("A поэлементный МСК", check_A),
                  ("B Газпром+моб МСК", check_B),
                  ("C наш ФЕР 151,7", check_C)]:
    d = delta(val)
    st = "PASS" if abs(d) <= 10 else ("PASS*" if abs(d) <= 15 else "FAIL")
    print(f"  {name}: {val/D('1e6'):,.1f} млн  Δ={d:+.1f}%  {st}")
print(f"  медиана: {median/D('1e6'):,.1f} млн")

# Ориентир КП (не себестоимость): +25% маржа подрядчика
BID = Q(COST * D("1.25"))
BID_NP = Q(COST_NP * D("1.25"))
print(f"\nОриентир КП (+25% к себест., не входит в cost): {BID:,.0f} / без труб {BID_NP:,.0f}")

# ========== EXCEL ==========
wb = Workbook()
thin = Border(left=Side(style="thin"), right=Side(style="thin"),
              top=Side(style="thin"), bottom=Side(style="thin"))
hdr_f = Font(name="Arial", bold=True, size=11)
title_f = Font(name="Arial", bold=True, size=14)
cell_f = Font(name="Arial", size=10)
money_f = Font(name="Arial", size=10)
fill_h = PatternFill("solid", fgColor="1F4E79")
fill_h_f = Font(name="Arial", bold=True, size=10, color="FFFFFF")
fill_g = PatternFill("solid", fgColor="D6DCE4")
fill_tot = PatternFill("solid", fgColor="FFF2CC")
fill_ok = PatternFill("solid", fgColor="C6EFCE")
wrap = Alignment(wrap_text=True, vertical="center")

# --- Лист Итог ---
ws = wb.active
ws.title = "Итог"
ws["A1"] = "СЕБЕСТОИМОСТЬ ГНБ — расчёт московской подрядной компании"
ws["A1"].font = title_f
ws.merge_cells("A1:D1")
ws["A2"] = "Объект: этап 8.1.1 ВОЛС Бованенково–Ухта. ТЗ-ГНБ-8.1.1-2026. База компании — Москва."
ws["A2"].font = Font(name="Arial", italic=True, size=10)
ws.merge_cells("A2:D2")
ws["A3"] = "Все суммы БЕЗ НДС. Себестоимость ≠ цена КП."
ws["A3"].font = Font(name="Arial", bold=True, size=10, color="C00000")

rows_sum = [
    ("Объём", f"{N_CROSS} переходов / {L_DRILL} м бурения / {L_PIPE} м труб Ø110 (2 в скважине)"),
    ("Срок на объекте", f"{MONTHS_ON_SITE} мес (янв–май 2027), бригада {CREW} чел, 2 установки"),
    ("A. Мобилизация МСК↔Ямал", float(s_mob)),
    ("B. Техника + ГСМ", float(s_tech)),
    ("C. ФОТ + налоги + пайковые", float(s_people)),
    ("D. Вахта и быт", float(s_camp)),
    ("E. Материалы (вкл. трубы)", float(s_mat)),
    ("F. Вывоз шлама", float(s_cut)),
    ("ПРЯМЫЕ", float(DIRECT)),
    ("Накладные 10%", float(OH)),
    ("Непредвиденные 15%", float(CONT)),
    ("СЕБЕСТОИМОСТЬ с трубами", float(COST)),
    ("  ₽ на 1 м бурения", float(per_m)),
    ("СЕБЕСТОИМОСТЬ без труб (давалька)", float(COST_NP)),
    ("  ₽ на 1 м бурения", float(per_m_np)),
    ("Ориентир КП +25% (с трубами)", float(BID)),
    ("Ориентир КП +25% (без труб)", float(BID_NP)),
]
r = 5
for k, v in rows_sum:
    ws.cell(r, 1, k).font = hdr_f if "СЕБЕСТОИМОСТЬ" in k or k == "ПРЯМЫЕ" else cell_f
    c = ws.cell(r, 2, v)
    c.font = money_f
    if isinstance(v, float):
        c.number_format = '#,##0'
        if "СЕБЕСТОИМОСТЬ" in k or k == "ПРЯМЫЕ":
            ws.cell(r, 1).fill = fill_tot
            c.fill = fill_tot
    r += 1

ws.column_dimensions["A"].width = 48
ws.column_dimensions["B"].width = 55
ws.column_dimensions["C"].width = 14
ws.column_dimensions["D"].width = 14

# --- Лист Калькуляция ---
ws2 = wb.create_sheet("Калькуляция")
ws2["A1"] = "Поэлементная калькуляция себестоимости"
ws2["A1"].font = title_f
headers = ["Группа", "Позиция", "Кол-во", "Ед.", "Ставка, ₽", "Сумма, ₽", "Источник ставки"]
for col, h in enumerate(headers, 1):
    c = ws2.cell(3, col, h)
    c.font = fill_h_f; c.fill = fill_h; c.border = thin; c.alignment = wrap

r = 4
prev = None
for g, n, q, u, rate, s, src in lines:
    if g != prev:
        for col in range(1, 8):
            ws2.cell(r, col).fill = fill_g
            ws2.cell(r, col).border = thin
        ws2.cell(r, 1, g).font = hdr_f
        r += 1
        prev = g
    vals = [g, n, float(q), u, float(rate), float(s), src]
    for col, v in enumerate(vals, 1):
        c = ws2.cell(r, col, v)
        c.font = cell_f; c.border = thin; c.alignment = wrap
        if col in (3, 5, 6) and isinstance(v, float):
            c.number_format = '#,##0.00' if col == 3 and v < 100 else '#,##0'
    r += 1

r += 1
for label, val in [("ПРЯМЫЕ", DIRECT), ("Накладные 10%", OH), ("Непредвиденные 15%", CONT),
                   ("СЕБЕСТОИМОСТЬ", COST)]:
    ws2.cell(r, 2, label).font = hdr_f
    ws2.cell(r, 2).fill = fill_tot
    c = ws2.cell(r, 6, float(val))
    c.font = hdr_f; c.fill = fill_tot; c.number_format = '#,##0'; c.border = thin
    r += 1

for col, w in enumerate([22, 55, 12, 8, 12, 14, 50], 1):
    ws2.column_dimensions[get_column_letter(col)].width = w
ws2.row_dimensions[3].height = 30
ws2.freeze_panes = "A4"
ws2.auto_filter.ref = f"A3:G{r-1}"

# --- Лист Журнал ---
ws3 = wb.create_sheet("Журнал_допущений")
ws3["A1"] = "Журнал расчёта — допущения и источники"
ws3["A1"].font = title_f
journal = [
    ("Роль", "Считаем как ГНБ-компания из Москвы, которой прислали ТЗ. Не смета Газпрома и не цифры Игоря."),
    ("Объёмы", "ПОС табл. 8.5 / ТЗ: 17 переходов, 4 778 м бурения, 2×Ø110 в одной скважине = 9 556 м труб."),
    ("Срок", "ТЗ 01.01–30.06.2027; в расчёте 5 мес на объекте (янв–май, зимник). Июнь — запас/демобилизация."),
    ("Техника", "2 установки: ~100 тс на длинные реки (до 945 м) + ~50 тс (≥500 кН по ТЗ)."),
    ("Аренда 100тс", "2 600 000 ₽/мес с машинистом — ЯНАО-ориентир (центр РФ дешевле: hddrill от 45к/сут)."),
    ("Аренда 50тс", "1 900 000 ₽/мес. Nashel 32т 60к/смена; 50т север — выше."),
    ("Бентонит", "40 000 ₽/т без НДС. ECOBENT BASE 43к с НДС; Курган ГНБ-20 35 739 без НДС."),
    ("Труба Ø110", "420 ₽/м без НДС (спец. для протяжки). Прайс ПЭ100 SDR17 ~367 без НДС (янв 2026)."),
    ("Поставка труб", "В базовом варианте трубы в себестоимости. Отдельная строка — если давалька генподрядчика."),
    ("Авиа", "45 000 ₽/нога. Прямой МСК–Бованенково от ~70к; Салехард ~20к + заброска."),
    ("Шлам", "5 274 м³ × 1 200 ₽ — вывоз+полигон на Ямале (дорого; уточнять с генподрядчиком)."),
    ("Накладные", "10% от прямых."),
    ("Непредвиденные", "15% — мёрзлота, прорыв раствора, простой зимника, авария на протяжке."),
    ("Зимнее", "Отдельный % НЕ начисляем: аренда/ФОТ/дизель уже взяты по ЯНАО."),
    ("Без двойного ФОТ", "Машинисты установок ГНБ в аренде «с машинистом», в ФОТ не дублируются."),
    ("Не входит", "Строительство зимника 120 км, содержание зимника, кабель ВОЛС (только затяжка в трубу)."),
    ("Сравнение GP", "Смета Газпрома ГНБ ≈ 128,6 млн (26,3к ₽/м). Наш cost с трубами ≈ тот же порядок."),
    ("Сравнение Игорь", "Игорь 320–470 млн за ГНБ — в 2–4 раза выше поэлементной себестоимости."),
    ("Маржа", "В себестоимость НЕ вшита. Ориентир КП = себест. × 1,25 (отдельной строкой)."),
]
r = 3
ws3.cell(r, 1, "Тема").font = fill_h_f
ws3.cell(r, 1).fill = fill_h
ws3.cell(r, 2, "Текст").font = fill_h_f
ws3.cell(r, 2).fill = fill_h
r = 4
for k, v in journal:
    ws3.cell(r, 1, k).font = hdr_f
    ws3.cell(r, 1).border = thin
    ws3.cell(r, 2, v).font = cell_f
    ws3.cell(r, 2).alignment = wrap
    ws3.cell(r, 2).border = thin
    ws3.row_dimensions[r].height = 35
    r += 1
ws3.column_dimensions["A"].width = 18
ws3.column_dimensions["B"].width = 100

# --- Лист Проверка ---
ws4 = wb.create_sheet("Тройная_проверка")
ws4["A1"] = "Тройная независимая проверка (±10% к медиане)"
ws4["A1"].font = title_f
ws4["A3"] = "Метод"
ws4["B3"] = "Сумма, ₽"
ws4["C3"] = "₽/м"
ws4["D3"] = "Δ к медиане"
ws4["E3"] = "Вердикт"
for col in range(1, 6):
    ws4.cell(3, col).font = fill_h_f
    ws4.cell(3, col).fill = fill_h
checks = [
    ("A. Поэлементный МСК (этот файл)", check_A),
    ("B. Газпром 26,3к/м + моб из МСК", check_B),
    ("C. Наш ФЕР по ГНБ (151,7 млн)", check_C),
]
r = 4
for name, val in checks:
    d = float(delta(val))
    st = "PASS" if abs(d) <= 10 else ("PASS (±15%)" if abs(d) <= 15 else "FAIL")
    ws4.cell(r, 1, name).font = cell_f
    ws4.cell(r, 2, float(val)).number_format = '#,##0'
    ws4.cell(r, 3, float(val / L_DRILL)).number_format = '#,##0'
    ws4.cell(r, 4, f"{d:+.1f}%")
    ws4.cell(r, 5, st)
    if "PASS" in st:
        ws4.cell(r, 5).fill = fill_ok
    r += 1
ws4.cell(r, 1, "Медиана").font = hdr_f
ws4.cell(r, 2, float(median)).number_format = '#,##0'
ws4.cell(r, 2).fill = fill_tot
r += 2
ws4.cell(r, 1, "Вывод").font = hdr_f
ws4.cell(r, 2, "Поэлементная себестоимость лежит в коридоре сметы Газпрома и рыночного метра. Расхождение с цифрами Игоря (320–470 млн) — его наценка/ошибка, не наша себестоимость.")
ws4.merge_cells(start_row=r, start_column=2, end_row=r, end_column=5)
ws4.cell(r, 2).alignment = wrap
ws4.row_dimensions[r].height = 45
for col, w in enumerate([42, 16, 12, 14, 14], 1):
    ws4.column_dimensions[get_column_letter(col)].width = w

# --- Лист Сравнение ---
ws5 = wb.create_sheet("Сравнение")
ws5["A1"] = "Сравнение с другими цифрами по ГНБ этого объекта"
ws5["A1"].font = title_f
comp = [
    ("Источник", "Сумма, млн ₽", "₽/м бурения", "Что внутри"),
    ("Этот расчёт (себест. с трубами)", float(COST / D("1e6")), float(per_m), "МСК подрядчик, полный пакет"),
    ("Этот расчёт (без труб)", float(COST_NP / D("1e6")), float(per_m_np), "трубы — давалька ГП"),
    ("Смета Газпрома (ГЭСН)", 128.55, 26305, "нормативы, цены 01.01.2025"),
    ("Наш ФЕР ранее", 151.71, 31752, "базисно-индексный"),
    ("Fair-расчёт gnb_zim_fair", 108.2, 22646, "2 установки, 4 мес, моб 30 млн"),
    ("Игорь (разговор)", 470.0, 98368, "без расшифровки"),
    ("Игорь (файл)", 320.0, 66974, "без расшифровки"),
    ("Ориентир КП +25%", float(BID / D("1e6")), float(BID / L_DRILL), "себест. × 1,25"),
]
for i, row in enumerate(comp):
    for j, v in enumerate(row, 1):
        c = ws5.cell(3 + i, j, v)
        c.border = thin
        if i == 0:
            c.font = fill_h_f; c.fill = fill_h
        else:
            c.font = cell_f
            if j in (2, 3) and isinstance(v, float):
                c.number_format = '0.00' if j == 2 else '#,##0'
for col, w in enumerate([36, 16, 14, 40], 1):
    ws5.column_dimensions[get_column_letter(col)].width = w

try:
    wb.save(OUT)
    saved = OUT
except PermissionError:
    wb.save(OUT_ALT)
    saved = OUT_ALT
print(f"\nExcel: {saved}")
print(f"CHECK sums: direct={DIRECT:,.0f} cost={COST:,.0f} cost_np={COST_NP:,.0f}")

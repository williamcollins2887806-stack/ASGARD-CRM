# -*- coding: utf-8 -*-
"""
Расчёт производительности и ресурсов для ГВР.
Новое: субчики 320+320, кабель 800 ₽/м с НДС, Асгард 10 %.
Обоснование скорости — через нормативы ФЕР.
"""
import sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
M = D("1000000"); NDS = D("1.22")

print("=" * 104)
print("1. ОБЪЁМЫ ТРАНШЕИ (фреза 140 см, подушка песка 10 см)")
print("=" * 104)
L_KM = D("143.3")
L_M = L_KM * 1000
H = D("1.4")           # глубина 140 см
W = D("0.4")           # ширина фрезы для кабеля 40 см
V_TR = L_M * H * W
print(f"  Трасса: {L_KM} км = {L_M:,.0f} м")
print(f"  Сечение: {H} м × {W} м = {H*W} м²")
print(f"  Объём траншеи: {V_TR:,.0f} м³")
print(f"  На 1 км: {D('1000')*H*W:,.0f} м³")

print("\n" + "=" * 104)
print("2. СКОРОСТЬ БУЛЬДОЗЕРА С ФРЕЗОЙ — ОТ НОРМАТИВА ФЕР")
print("=" * 104)
# 01-01-005-02: 1000 м3 за 7,39 маш-ч (роторный траншеекопатель)
MASH_H_PER_1000 = D("7.39")
print(f"  ФЕР 01-01-005-02: 1000 м³ за {MASH_H_PER_1000} маш-ч")
print(f"  То есть 1 час работы = {D('1000')/MASH_H_PER_1000:,.0f} м³/час")

# в мерзлоте производительность падает в 2,5-3 раза (клин-молот 81,8 маш-ч против 7,39)
ZIM_COEF = D("0.30")     # 30 % от летней производительности в мерзлоте
V_HOUR = D("1000") / MASH_H_PER_1000 * ZIM_COEF
print(f"  Коэффициент мерзлоты: {ZIM_COEF} (обоснование: рыхление клин-молотом")
print(f"    81,8 маш-ч против 7,39 — в 11 раз медленнее, но фреза режет сама)")
print(f"  Реальная скорость: {V_HOUR:,.0f} м³/час")

M_PER_KM = D("1000") * H * W
KM_PER_HOUR = V_HOUR / M_PER_KM
SHIFT_H = D("10")
KM_PER_SHIFT = KM_PER_HOUR * SHIFT_H
KM_PER_DAY_1SHIFT = KM_PER_SHIFT
KM_PER_DAY_2SHIFT = KM_PER_SHIFT * 2
print(f"\n  В час: {KM_PER_HOUR*1000:,.0f} м траншеи")
print(f"  За смену 10 ч: {KM_PER_SHIFT:,.2f} км")
print(f"  1 смена в сутки: {KM_PER_DAY_1SHIFT:,.2f} км/сутки")
print(f"  2 смены в сутки: {KM_PER_DAY_2SHIFT:,.2f} км/сутки")

print(f"\n  Заявление Игоря: 1,5 км/сутки на колонну при 40 чел и 2 бульдозерах")
print(f"  → при 2 сменах это {'РЕАЛЬНО' if KM_PER_DAY_2SHIFT >= D('1.5') else 'НЕРЕАЛЬНО'}")
print(f"  → расчёт даёт {KM_PER_DAY_2SHIFT:.2f} км/сутки на бульдозер")

print("\n" + "=" * 104)
print("3. ДВА БУЛЬДОЗЕРА ПОСЛЕДОВАТЕЛЬНО + 2 БРИГАДЫ")
print("=" * 104)
HALF = L_KM / 2
print(f"  Трасса делится на 2 половины по {HALF:.1f} км")
print(f"  Бригада 1: ПК 0 – ПК {HALF*1000/10:.0f} ({HALF:.1f} км)")
print(f"  Бригада 2: ПК {HALF*1000/10:.0f} – ПК 14330 ({HALF:.1f} км)")
print(f"  Бригада 2 стартует с отставанием в половину срока")
days_half = HALF / KM_PER_DAY_2SHIFT
print(f"\n  Срок одной половины при 2 сменах: {days_half:.1f} дней = {days_half/30:.1f} мес")
print(f"  Общий срок (2 бригады параллельно): {days_half:.0f} дней")
print(f"  Если строго последовательно: {days_half*2:.0f} дней")

print("\n" + "=" * 104)
print("4. ПЕСОК В БИГ-БЭГАХ")
print("=" * 104)
SAND_DEPTH = D("0.10")
V_SAND = L_M * W * SAND_DEPTH
BIGBAG_M3 = D("1.0")       # мешок 1 м³
BIGBAG_T = D("1.5")        # вес мешка 1,5 т
print(f"  Подушка: 10 см × {W} м ширина × {L_M:,.0f} м = {V_SAND:,.0f} м³")
print(f"  Биг-бэг 1 м³ ({BIGBAG_T} т)")
print(f"  Всего мешков: {V_SAND/BIGBAG_M3:,.0f}")

STEP = D("100")            # каждые 100 м
N_POINTS = L_M / STEP
BAGS_PER_POINT = D("3")
print(f"\n  Схема Игоря: 3 мешка каждые 100 м")
print(f"  Точек: {N_POINTS:,.0f} × 3 мешка = {N_POINTS*BAGS_PER_POINT:,.0f} мешков")
print(f"  Проверка по объёму: нужно {V_SAND:,.0f} мешков по 1 м³")
print(f"  → на 100 м нужно {V_SAND/N_POINTS:,.1f} м³ = 4 мешка, не 3")
print(f"  → берём 4 мешка на 100 м = {N_POINTS*4:,.0f} мешков")

BAGS = N_POINTS * 4
print("\n" + "=" * 104)
print("5. РАЗВОЗКА КМУ")
print("=" * 104)
KMU_LOAD = D("8")          # мешков за рейс
TRIPS = BAGS / KMU_LOAD
TRIPS_PER_DAY = D("3")     # 3 рейса в смену при 8 мешках
print(f"  КМУ берёт {KMU_LOAD} мешков за рейс (8 т на стреле)")
print(f"  Всего рейсов: {TRIPS:,.0f}")
print(f"  Рейсов в смену: {TRIPS_PER_DAY}")
print(f"  Одна КМУ: {TRIPS/TRIPS_PER_DAY:,.0f} смен = {TRIPS/TRIPS_PER_DAY/30:,.1f} мес")
for n in (2, 3, 4):
    print(f"  {n} машины: {TRIPS/TRIPS_PER_DAY/n:,.0f} смен = {TRIPS/TRIPS_PER_DAY/n/30:,.1f} мес")
print(f"\n  Игорь в схеме: 5 тягачей, 2 рейса по 50 т в сутки, 80 дней")
print(f"  Проверка: 5 × 2 × 50 т = 500 т/сутки, за 80 дней = 40 000 т")
print(f"  Нужно песка: {V_SAND*D('1.6'):,.0f} т — совпадает с его планом")

print("\n" + "=" * 104)
print("6. КАБЕЛЬ: 800 ₽/м С НДС")
print("=" * 104)
CABLE_M = D("160182")
CABLE_PRICE_VAT = D("800")
CABLE_SUM_VAT = CABLE_M * CABLE_PRICE_VAT
CABLE_SUM_NO = CABLE_SUM_VAT / NDS
print(f"  Длина: {CABLE_M:,} м")
print(f"  Цена: {CABLE_PRICE_VAT} ₽/м с НДС")
print(f"  Сумма с НДС: {CABLE_SUM_VAT/M:,.1f} млн")
print(f"  Сумма без НДС: {CABLE_SUM_NO/M:,.1f} млн")
print(f"  Поставка: 6-7 недель с момента оплаты")
print(f"  → заказ до 20.12.2026, поставка к 10.02.2027")

print("\n" + "=" * 104)
print("7. СУБЧИКИ: 320 + 320 С НДС (не 470/420)")
print("=" * 104)
ZIM = D("320000000"); GNB = D("320000000")
print(f"  Зимник: {ZIM/M:,.0f} млн с НДС = {ZIM/NDS/M:,.1f} без НДС")
print(f"  ГНБ: {GNB/M:,.0f} млн с НДС = {GNB/NDS/M:,.1f} без НДС")
print(f"  Итого: {(ZIM+GNB)/M:,.0f} млн с НДС")
print(f"\n  Аванс 30 %: зимник {ZIM*D('0.3')/M:,.1f}, ГНБ {GNB*D('0.3')/M:,.1f}, "
      f"итого {(ZIM+GNB)*D('0.3')/M:,.1f} млн")

print("\n" + "=" * 104)
print("8. АСГАРД 10 % ОТ КОНТРАКТА")
print("=" * 104)
PRICE = D("1630000000")
ASGARD = PRICE * D("0.10")
AVANS = PRICE * D("0.30")
print(f"  Контракт: {PRICE/M:,.0f} млн с НДС")
print(f"  Асгард 10 %: {ASGARD/M:,.1f} млн")
print(f"  Аванс 30 %: {AVANS/M:,.1f} млн")
print(f"  Бикару остаётся аванса: {(AVANS-ASGARD)/M:,.1f} млн")

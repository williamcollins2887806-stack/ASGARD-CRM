# -*- coding: utf-8 -*-
"""
ГВР: график выполнения работ по дням, параметризованный по дате старта.
Два варианта: 1) успевает за сезон, 2) не успевает.
Основа: 320+320 субчики, кабель 800 ₽/м с НДС, Асгард 10 %.
"""
import json, sys
from datetime import date, timedelta
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
M = D("1000000"); NDS = D("1.22")

# ============ ПАРАМЕТРЫ (меняются в одном месте)
P = dict(
    contract_date=date(2026, 12, 11),
    avans_lag=7,                 # дней до аванса
    start_delay=5,               # мобилизация после аванса
    price_vat=D("1630000000"),
    asgard_pct=D("0.10"),
    zim_vat=D("320000000"),
    gnb_vat=D("320000000"),
    cable_price=D("800"),        # ₽/м с НДС
    cable_len=D("160182"),       # м
    cable_delivery=49,           # дней (7 недель)
    km_trench=D("143.3"),
    tr_w=D("0.4"), tr_h=D("1.4"),
    km_day_dz=D("1.45"),         # км/сутки бульдозер 2 смены
    zim_km=D("120"),
    zim_speed=D("3"),            # км/сутки бригада
)

print("=" * 104)
print("ПАРАМЕТРЫ")
print("=" * 104)
for k, v in P.items():
    print(f"  {k:<18}{v}")

# ============ КЛЮЧЕВЫЕ ДАТЫ
d0 = P["contract_date"]
d_avans = d0 + timedelta(days=P["avans_lag"])
d_start = d_avans + timedelta(days=P["start_delay"])
print("\n" + "=" * 104)
print("КЛЮЧЕВЫЕ ДАТЫ (вариант 1)")
print("=" * 104)
print(f"  Контракт:                 {d0:%d.%m.%Y}")
print(f"  Аванс на ОБС (+7 дн):     {d_avans:%d.%m.%Y}")
print(f"  Старт работ (+5 дн):      {d_start:%d.%m.%Y}")
d_cable_order = d_avans + timedelta(days=3)
d_cable_get = d_cable_order + timedelta(days=P["cable_delivery"])
print(f"  Заказ кабеля:             {d_cable_order:%d.%m.%Y}")
print(f"  Поставка кабеля (7 нед):  {d_cable_get:%d.%m.%Y}")

# зимник
zim_days_1brig = int(P["zim_km"] / P["zim_speed"])
zim_days_2brig = int(P["zim_km"] / 2 / P["zim_speed"])
d_zim_end_1 = d_start + timedelta(days=zim_days_1brig)
d_zim_end_2 = d_start + timedelta(days=zim_days_2brig)
print(f"\n  Зимник 1 бригада: {zim_days_1brig} дн → {d_zim_end_1:%d.%m.%Y}")
print(f"  Зимник 2 бригады: {zim_days_2brig} дн → {d_zim_end_2:%d.%m.%Y}")
print(f"  Срок 'до конца января': 31.01.2027")
print(f"  1 бригада: {'УСПЕВАЕТ' if d_zim_end_1 <= date(2027,1,31) else 'НЕ УСПЕВАЕТ'}")
print(f"  2 бригады: {'УСПЕВАЕТ' if d_zim_end_2 <= date(2027,1,31) else 'НЕ УСПЕВАЕТ'}")

# траншея
half = P["km_trench"] / 2
trench_days_half = int(half / P["km_day_dz"])
d_tr1_end = d_start + timedelta(days=trench_days_half)
d_tr2_start = d_start + timedelta(days=trench_days_half)
d_tr2_end = d_tr2_start + timedelta(days=trench_days_half)
print(f"\n  Траншея {P['tr_w']}×{P['tr_h']} м, {P['km_day_dz']} км/сутки на бульдозер")
print(f"  Половина трассы: {half:.1f} км → {trench_days_half} дн")
print(f"  Бригада 1: {d_start:%d.%m} → {d_tr1_end:%d.%m.%Y}")
print(f"  Бригада 2: {d_tr2_start:%d.%m} → {d_tr2_end:%d.%m.%Y} (отставание полсрока)")

# кабель и укладка
d_lay_start = max(d_cable_get, d_tr1_end)
lay_days = int(P["km_trench"] / D("2.5"))     # 2,5 км/сутки укладка
d_lay_end = d_lay_start + timedelta(days=lay_days)
print(f"\n  Укладка кабеля: старт {d_lay_start:%d.%m.%Y} (ждём кабель + траншею)")
print(f"  Темп 2,5 км/сутки → {lay_days} дн → финиш {d_lay_end:%d.%m.%Y}")

# ГНБ
gnb_days = 120
d_gnb_start = d_start
d_gnb_end = d_gnb_start + timedelta(days=gnb_days)
print(f"\n  ГНБ 16 переходов: {d_gnb_start:%d.%m.%Y} → {d_gnb_end:%d.%m.%Y}")

# муфты и ПНР
d_muft_start = d_lay_end
muft_days = 60
d_muft_end = d_muft_start + timedelta(days=muft_days)
d_pnr = d_muft_end + timedelta(days=20)
print(f"  Муфты 81 шт: {d_muft_start:%d.%m.%Y} → {d_muft_end:%d.%m.%Y}")
print(f"  ПНР: {d_pnr:%d.%m.%Y}")
print(f"\n  ФИНИШ всего: {d_pnr:%d.%m.%Y}")

json.dump(dict(
    params={k: str(v) for k, v in P.items()},
    dates=dict(contract=str(d0), avans=str(d_avans), start=str(d_start),
               cable_order=str(d_cable_order), cable_get=str(d_cable_get),
               zim_end_1=str(d_zim_end_1), zim_end_2=str(d_zim_end_2),
               tr1_end=str(d_tr1_end), tr2_start=str(d_tr2_start), tr2_end=str(d_tr2_end),
               lay_start=str(d_lay_start), lay_end=str(d_lay_end),
               gnb_end=str(d_gnb_end), muft_end=str(d_muft_end), pnr=str(d_pnr)),
    days=dict(zim1=zim_days_1brig, zim2=zim_days_2brig, trench=trench_days_half,
              lay=lay_days, gnb=gnb_days, muft=muft_days),
), open(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_gvr.json", "w", encoding="utf-8"),
    ensure_ascii=False, indent=2)
print("\nwrote _gvr.json")

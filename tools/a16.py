# -*- coding: utf-8 -*-
"""ИТОГОВАЯ СВЕРКА: все цифры смет против расчёта."""
import zipfile, io, re, sys, collections
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D

M=D("1000000")
Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]
docs=[]
for n in cand:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    props = inner.read("Properties.txt").decode("cp1251","ignore")
    data = inner.read("Data.xml").decode("cp1251","ignore")
    mt = re.search(r"Total=([\d.]+)", props)
    docs.append((n, float(mt.group(1)) if mt else 0.0, data))

print("="*110)
print("1. СМЕТЫ ГАЗПРОМА 8.1.1 — СОСТАВ 430,4 МЛН")
print("="*110)
GROUPS = {
    "Трасса (земля, кабель, муфты, КИП)": ["Работы по трассе"],
    "ГНБ переходы (1–10 + ответвления)": ["Работы ГНБ"],
    "Материалы подрядчика": ["ОСНОВНЫЕ МАТЕРИАЛЫ","ПРОЧИЕ МТР","ОБОРУДОВАНИЕ"],
    "КОТ и муфты в КОТ": ["Установка КОТ"],
    "Измерения ВОЛС (ПНР)": ["Измерения"],
    "Переходы через газопровод и др.": ["Работы по трассе на переходе","переезд"],
    "Рекультивация": ["рекультивация"],
    "Карьерный грунт": ["Карьерный"],
    "Вывоз отходов бурения": ["Вывоз отходов"],
    "Площадка": ["Работы по площадке"],
}
chap = collections.Counter()
for n,t,d in docs:
    for m in re.finditer(r'<Chapter Caption="([^"]{2,90})"[^>]*>(.*?)</Chapter>', d, re.S):
        cap=m.group(1).strip()
        s=sum(float(x.replace(",",".")) for x in re.findall(r'TotalCurr="([\d,\.]+)"', m.group(2)))
        chap[cap]+=s
res=collections.Counter()
for cap,v in chap.items():
    placed=False
    for g,keys in GROUPS.items():
        if any(k.lower() in cap.lower() for k in keys):
            res[g]+=v; placed=True; break
    if not placed: res[f"прочее: {cap[:40]}"]+=v
tot=0
for g,v in res.most_common():
    print(f"  {v/1e6:>9,.2f} млн | {g}")
    tot+=v
print(f"  {'-'*9}")
print(f"  {tot/1e6:>9,.2f} млн | ИТОГО")
print(f"  Фактическая сумма смет: {sum(d[1] for d in docs)/1e6:,.2f} млн")

print("\n"+"="*110)
print("2. ЧЕГО В СМЕТАХ НЕТ (а ПОС требует)")
print("="*110)
MISSING = [
    ("Зимник 120 км (автозимник)", "ПОС раздел 8.8 — временная дорога вдоль трассы", D("320000000")),
    ("Вахтовый городок 184 места", "ПОС табл. 15.2 — 50 мобильных зданий", D("101000000")),
    ("Зимнее удорожание", "WinterMode=None во всех 86 сметах", None),
    ("Вахтовая надбавка 1,43", "ПОС стр.125 — коэффициент интенсификации", None),
    ("Перебазировка техники", "0 позиций", None),
    ("Проживание и питание", "0 позиций, отнесено в накладные", None),
]
for nm, why, amt in MISSING:
    a = f"{amt/M:>6,.0f} млн" if amt else "   —   "
    print(f"  {a} | {nm:<34} | {why}")

print("\n"+"="*110)
print("3. КАБЕЛЬ: СМЕТЫ vs НАШ РАСЧЁТ")
print("="*110)
print(f"""
  В сметах Газпрома 18 позиций кабеля:
    Всего:      162 297 м
    Сумма:       86,92 млн
    Средняя:        536 ₽/м
    Диапазон:   374 – 667 ₽/м
      ОПН-ДА2-06-072 (72 волокна):  640–667 ₽/м
      ОПН-ДА2-06-048 (48 волокон):  374–511 ₽/м
""")
CAB_SM = D("86918722")
CAB_OUR = D("160182")*D("800")
print(f"  Наш кабель 160 182 м × 800 ₽ = {CAB_OUR/M:,.1f} млн с НДС")
print(f"  В сметах на 162 297 м       = {CAB_SM/M:,.1f} млн")
print(f"  РАЗНИЦА                      = {(CAB_OUR-CAB_SM)/M:,.1f} млн")
print(f"  Разница в цене: {800-536} ₽/м")
print(f"\n  ВАЖНО: сметы в базе 2001 г. без индексации?")
print(f"  Если 430,4 млн — это УЖЕ текущие цены (2025-2026), то индекс не нужен.")
print(f"  Проверить: PriceLevel и BasePrices в смете.")

# -*- coding: utf-8 -*-
"""Сверка двумя способами + что реально в 430 млн."""
import zipfile, io, re, sys, collections
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D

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

pat = re.compile(r'<Itog Caption="Всего по позиции"([^/>]*)/?>')
rows=[]
for n,t,d in docs:
    parts = re.split(r'(?=<Chapter Caption=")', d)
    for p in parts[1:]:
        mc = re.match(r'<Chapter Caption="([^"]*)"', p)
        if not mc: continue
        cap=mc.group(1).strip()
        s=0.0
        for m in pat.finditer(p):
            a=re.search(r'TotalCurr="([\d,\.]+)"', m.group(1))
            if a: s+=float(a.group(1).replace(",","."))
        rows.append((cap,s))

g=collections.Counter()
for c,v in rows: g[c]+=v
GNB=sum(v for c,v in g.items() if "ГНБ" in c)
TRS=sum(v for c,v in g.items() if "по трассе" in c and "переход" not in c)
PER=sum(v for c,v in g.items() if "по трассе на переходе" in c)
MTR=sum(v for c,v in g.items() if "МТР" in c or "МАТЕРИАЛЫ" in c or "ОБОРУДОВАНИЕ" in c)
KOT=sum(v for c,v in g.items() if "КОТ" in c)
GRU=sum(v for c,v in g.items() if "Карьерный" in c)
REK=sum(v for c,v in g.items() if "екультивация" in c)
IZM=sum(v for c,v in g.items() if "Измерения" in c)
OTX=sum(v for c,v in g.items() if "отходов" in c)
PLO=sum(v for c,v in g.items() if "площадк" in c)
PEREE=sum(v for c,v in g.items() if "переезд" in c)

print("="*106)
print("МАТЕРИАЛЫ, ПО КОТОРЫМ МЫ СПОРИМ")
print("="*106)
CAB=D("86918722")
print(f"""  Кабель в сметах (18 позиций, 162 297 м): {CAB/D('1e6'):>7,.2f} млн
  Остальные МТР (муфты, КИП, лотки):       {(D(str(MTR))-CAB)/D('1e6'):>7,.2f} млн
  ────────────────────────────────────────────────────
  Всего МТР подрядчика:                    {D(str(MTR))/D('1e6'):>7,.2f} млн""")

print("\n"+"="*106)
print("СТРУКТУРА 430,4 МЛН")
print("="*106)
ITEMS = [
    ("ГНБ, 16 переходов (158,9 млн — работы+материалы)", GNB),
    ("Трасса основная (земля, укладка, муфты)", TRS),
    ("МТР подрядчика (кабель 86,9 + прочее)", MTR),
    ("Переходы через препятствия (работы по трассе)", PER),
    ("КОТ и муфты в КОТ", KOT),
    ("Карьерный грунт", GRU),
    ("Рекультивация (техн. + биол.)", REK),
    ("Измерения ВОЛС (ПНР)", IZM),
    ("Площадки", PLO),
    ("Вывоз отходов бурения", OTX),
    ("Переезды через газопровод", PEREE),
]
s=0
for nm,v in ITEMS:
    print(f"  {D(str(v))/D('1e6'):>8,.2f} млн | {nm}")
    s+=v
print(f"  {'-'*8}")
print(f"  {D(str(s))/D('1e6'):>8,.2f} млн | сумма позиций")
print(f"  {sum(d[1] for d in docs)/1e6:>8,.2f} млн | Total смет")
print(f"\n  Разница {abs(s-sum(d[1] for d in docs))/1e6:,.2f} млн — вложенные итоги/округление")

print("\n"+"="*106)
print("НАШ РАСЧЁТ vs СМЕТЫ — КЛЮЧЕВЫЕ РАСХОЖДЕНИЯ")
print("="*106)
OUR_GNB = D("320000000")
print(f"""
  ГНБ:
    Сметы Газпрома (16 переходов):     {D(str(GNB))/D('1e6'):>7,.2f} млн
    Игорь платит субчику:            {OUR_GNB/D('1e6'):>7,.2f} млн с НДС
    РАЗНИЦА:                         {(OUR_GNB-D(str(GNB)))/D('1e6'):>+7,.2f} млн
    → Игорь переплачивает субчику {(OUR_GNB-D(str(GNB)))/OUR_GNB*100:,.0f} % от сметной цены

  Кабель:
    Сметы (536 ₽/м):                    {CAB/D('1e6'):>7,.2f} млн
    Игорь покупает (800 ₽/м):          128.15 млн
    РАЗНИЦА:                            {D('41.2'):>+7,.2f} млн

  Чего в сметах Газпрома НЕТ вовсе:
    Зимник 120 км                  320.00 млн
    Вахтовый городок 184 места     101.00 млн
    Зимнее удорожание                WinterMode=None — 0
    Вахтовая надбавка 1,43           не применена
""")

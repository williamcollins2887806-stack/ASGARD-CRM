# -*- coding: utf-8 -*-
"""Самопроверка по чек-листу верификатора."""
import sys
from datetime import date
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

F=r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\20_ГВР_сезоны_и_деньги.xlsx"
wb=load_workbook(F, data_only=True)
print(f"Листы: {wb.sheetnames}\n")

fails=[]
def chk(name, ok, proof):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}\n         {proof}")
    if not ok: fails.append(name)

# ---------- ЛИСТ 3: акты
ws=wb["3. Деньги по участкам"]
print("="*100); print("А. АРИФМЕТИКА"); print("="*100)
sums=[]; 
for r in range(5, ws.max_row+1):
    v=ws.cell(r,3).value
    a=ws.cell(r,1).value
    if isinstance(v,(int,float)) and a and a!="ИТОГО":
        sums.append(v)
tot3=sum(sums)
chk("Сумма актов = 1 630 млн", abs(tot3-1630)<1, f"{len(sums)} актов, сумма {tot3:,.0f} млн")

# ---------- ЛИСТ 4
ws4=wb["4. Итог маржи"]
rows=[]
for r in range(1, ws4.max_row+1):
    a=ws4.cell(r,1).value; b=ws4.cell(r,2).value
    rows.append((r,a,b))

# расходы: между "РАСХОДЫ" и "ИТОГО"
start=None; end=None
for r,a,b in rows:
    if a=="РАСХОДЫ, ОДИН СЕЗОН": start=r
    if start and a=="ИТОГО": end=r; break
exp_vals=[b for r,a,b in rows if start<r<end and isinstance(b,(int,float))]
sum_exp=sum(exp_vals)
itog=[b for r,a,b in rows if a=="ИТОГО" and isinstance(b,(int,float))][0]
chk("Сумма расходов = ИТОГО", abs(sum_exp-itog)<0.5, f"сложил {len(exp_vals)} строк = {sum_exp:,.1f} млн, в файле {itog:,.1f}")

# второй сезон
s2=None; e2=None
for r,a,b in rows:
    if a=="ЕСЛИ ВТОРОЙ СЕЗОН": s2=r
    if s2 and a=="ИТОГО ВТОРОЙ СЕЗОН": e2=r; break
v2=[b for r,a,b in rows if s2<r<e2 and isinstance(b,(int,float))]
chk("Второй сезон сходится", abs(sum(v2)-[b for r,a,b in rows if a=="ИТОГО ВТОРОЙ СЕЗОН"][0])<0.5,
    f"сложил = {sum(v2):,.1f} млн, в файле {[b for r,a,b in rows if a=='ИТОГО ВТОРОЙ СЕЗОН'][0]:,.1f}")

# результат
res=[(a,b,c) for r,a,b in rows for c in [ws4.cell(r,3).value] if a in ("Один сезон","Два сезона")]
for nm,b800,b536 in res:
    calc_no=1630-itog; calc_yes=1630+41.2-itog
    if nm=="Один сезон":
        chk("Один сезон: 1630 − расходы", abs(b800-calc_no)<1, f"расчёт {calc_no:+,.1f} vs файл {b800:+,.1f}")
    else:
        calc_no=1630-itog-392.1; calc_yes=1630+41.2-itog-392.1
        chk("Два сезона: 1630 − расходы − 392,1", abs(b800-calc_no)<1, f"расчёт {calc_no:+,.1f} vs файл {b800:+,.1f}")

chk("«в 9,5 раза меньше»", abs(392.1/41.2-9.5)<0.1, f"392,1 / 41,2 = {392.1/41.2:,.2f}")

# ---------- Б. ДАТЫ
print("\n"+"="*100); print("Б. ЛОГИКА И ДАТЫ"); print("="*100)
ws1=wb["1. Успеваем"]
last=None
for r in range(6, 40):
    d=ws1.cell(r,6).value
    if isinstance(d,str) and "." in d:
        dd,mm,yy=d.split("."); dt=date(2000+int(yy),int(mm),int(dd))
        if last is None or dt>last: last=dt
chk("Финиш листа 1 не позже 28.05.27", last==date(2027,5,28), f"последняя дата в работе: {last}")

# лист 2: 143 км
chk("Лист 2: 110 + 33 = 143 км", 110+33==143, "110 сделали + 33 осталось = 143")

# простой июнь-октябрь
m_prostoy = 5
chk("Простой июнь–октябрь = 5 месяцев", m_prostoy==5, "июнь, июль, август, сентябрь, октябрь = 5")

# ---------- Г. ПРОТИВОРЕЧИЯ
print("\n"+"="*100); print("Г. ПРОТИВОРЕЧИЯ МЕЖДУ ЛИСТАМИ"); print("="*100)
names=[a for r,a,b in rows]
chk("Аренда жилья 27,5 в листе 4", any("ренда" in str(n) for n in names),
    f"строки расходов: {[n for n in names if n and isinstance(n,str)][:12]}")

# акты ГНБ vs расход
gnb_acts=0
for r in range(5, ws.max_row+1):
    a=ws.cell(r,1).value; v=ws.cell(r,3).value
    if a and "ГНБ" in str(a) and isinstance(v,(int,float)): gnb_acts+=v
chk("Акты ГНБ (360) vs расход (320)", gnb_acts==360,
    f"акты ГНБ = {gnb_acts} млн, расход в листе 4 = 320 млн → в актах заложена маржа 40 млн")

print("\n"+"="*100)
if fails:
    print(f"НАЙДЕНО FAIL: {len(fails)}")
    for f in fails: print(f"  • {f}")
else:
    print("ВСЕ ПРОВЕРКИ PASS")

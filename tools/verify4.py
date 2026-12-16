# -*- coding: utf-8 -*-
"""Полная проверка v4: всё сходится?"""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook
F=r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\20_ГВР_сезоны_и_деньги.xlsx"
wb=load_workbook(F, data_only=True)
fails=[]

def chk(n, ok, p):
    print(f"  [{'PASS' if ok else 'FAIL'}] {n}\n         {p}")
    if not ok: fails.append(n)

print("="*102); print("ПРОВЕРКА v4"); print("="*102)

# лист 3 акты
ws=wb["3. Деньги по участкам"]
acts=[]
for r in range(5, 24):
    a=ws.cell(r,1).value; c=ws.cell(r,3).value
    if a and a!="ИТОГО" and isinstance(c,(int,float)): acts.append(c)
chk("Акты: сумма = 1630", abs(sum(acts)-1630)<1, f"{len(acts)} актов, {sum(acts):,.0f} млн")

# лист 4
ws4=wb["4. Итог маржи"]
rows=[(r, ws4.cell(r,1).value, ws4.cell(r,2).value, ws4.cell(r,3).value)
      for r in range(1, ws4.max_row+1)]
s=None; e=None
for r,a,b,c in rows:
    if a=="РАСХОДЫ, ОДИН СЕЗОН": s=r
    if s and a=="ИТОГО": e=r; break
vals=[b for r,a,b,c in rows if s<r<e and isinstance(b,(int,float))]
itog=[b for r,a,b,c in rows if a=="ИТОГО" and isinstance(b,(int,float))][0]
chk("Расходы сходятся", abs(sum(vals)-itog)<0.5, f"{len(vals)} строк = {sum(vals):,.1f} vs ИТОГО {itog:,.1f}")

chk("Аренда жилья есть в расходах", any("ренда" in str(a) for r,a,b,c in rows),
    "строки: "+", ".join(str(a) for r,a,b,c in rows[s+1:e] if a))
chk("Городок в расходах ОТСУТСТВУЕТ (вагоны в содержании)",
    not any(a and "Городок" in str(a) for r,a,b,c in rows[s+1:e]),
    "нет двойного счёта на 101 млн")

# маржа
res={}
for r,a,b,c in rows:
    if a in ("Один сезон","Два сезона","Один сезон + городок с нуля"):
        res[a]=(b,c)
print(f"\n  Маржа: {res}")
chk("Один сезон = 1630 − расходы", abs(res["Один сезон"][0]-(1630-itog))<1,
    f"{1630-itog:+,.1f} vs {res['Один сезон'][0]:+,.1f}")
chk("Два сезона = 1630 − расходы − 392,1", abs(res["Два сезона"][0]-(1630-itog-392.1))<1,
    f"{1630-itog-392.1:+,.1f} vs {res['Два сезона'][0]:+,.1f}")

print("\n"+"="*102)
print("ИТОГ")
print("="*102)
if fails:
    for f in fails: print(f"  FAIL: {f}")
else:
    print("  Все проверки PASS")

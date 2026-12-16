# -*- coding: utf-8 -*-
"""Кабель в сметах Газпрома: метры, суммы, цена за метр."""
import zipfile, io, re, sys
sys.stdout.reconfigure(encoding="utf-8")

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

rows=[]
for n,t,d in docs:
    for m in re.finditer(r'<Position Caption="([^"]*волоконно-оптический[^"]*)"([^>]*)>', d, re.I):
        cap=m.group(1); attrs=m.group(2)
        q=re.search(r'Quantity="([\d\.,]+)"',attrs)
        un=re.search(r'Units="([^"]*)"',attrs)
        body=d[m.end():m.end()+1200]
        pz=re.search(r'<Itog Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"',body)
        if not pz:
            pz=re.search(r'TotalCurr="([\d,\.]+)"',body)
        if not q or not pz: continue
        qty=float(q.group(1).replace(",","."))
        amt=float(pz.group(1).replace(",","."))
        rows.append((n,cap,qty,un.group(1) if un else "",amt))

print("="*118)
print(f"ВОЛОКОННО-ОПТИЧЕСКИЙ КАБЕЛЬ В СМЕТАХ — {len(rows)} позиций")
print("="*118)
print(f"{'Модель':<34}{'метров':>10}{'сумма, ₽':>16}{'₽/м':>10}")
print("-"*72)
tot_m=0; tot_a=0
for n,cap,qty,un,amt in rows:
    model = re.search(r'(ОПН-[\w\-]+?)(?:\s|ТУ|$)', cap)
    model = model.group(1) if model else cap[:32]
    pm = amt/qty if qty else 0
    tot_m+=qty; tot_a+=amt
    print(f"{model:<34}{qty:>10,.0f}{amt:>16,.0f}{pm:>10,.0f}")
print("-"*72)
print(f"{'ИТОГО':<34}{tot_m:>10,.0f}{tot_a:>16,.0f}{tot_a/tot_m if tot_m else 0:>10,.0f}")
print(f"\nВсего кабеля в сметах: {tot_m:,.0f} м = {tot_m/1000:,.1f} км")
print(f"Сумма: {tot_a/1e6:,.2f} млн")
print(f"Средняя цена: {tot_a/tot_m:,.0f} ₽/м (с НДС? проверяем)")
print(f"\nДля сравнения: ОПН-ДА2 в смете Газпрома ~640-670 ₽/м")
print(f"Наш кабель: 800 ₽/м")
print(f"Разница: {(800-tot_a/tot_m):,.0f} ₽/м = {(800-tot_a/tot_m)*tot_m/1e6:,.1f} млн")

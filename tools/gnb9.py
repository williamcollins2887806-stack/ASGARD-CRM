# -*- coding: utf-8 -*-
"""Сводная таблица ГНБ: переход → длина, диаметр, стоимость, КЛС."""
import zipfile, io, re, sys, collections
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

rows=[]
for n in cand:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    data  = inner.read("Data.xml").decode("cp1251","ignore")
    # файл = одна КЛС
    mm=re.search(r"(\d+)\s+5-1-(\d+)Р", n)
    kls = f"5-1-{mm.group(2)}Р" if mm else n.split("/")[-1][:14]
    for m in re.finditer(r'<Chapter Caption="(Работы ГНБ[^"]*)"[^>]*>', data):
        cap=m.group(1)
        end=data.find('</Chapter>', m.end())
        body=data[m.end():end if end>0 else len(data)]
        tot=sum(float(x.replace(",",".")) for x in re.findall(r'Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"', body))
        if tot < 1e6: continue
        lens=[]
        diam=[]
        for pm in re.finditer(r'<Position Caption="(Устройство закрытого подземного перехода[^"]*)"([^>]*)>', body):
            q=re.search(r'Quantity="([^"]*)"', pm.group(2))
            if q: lens.append(q.group(1))
            d=re.findall(r"(?:Ду|DN|диаметр\w*)\s*(\d+)", pm.group(1))
            diam+=d
        # трубы в разделе МТР
        pipes=[]
        for pm in re.finditer(r'<Position Caption="([^"]*(?:Труба|труба)[^"]*)"([^>]*)>', body):
            q=re.search(r'Quantity="([^"]*)"', pm.group(2))
            un=re.search(r'Units="([^"]*)"', pm.group(2))
            pipes.append((pm.group(1)[:70], q.group(1) if q else "", un.group(1) if un else ""))
        rows.append((kls, cap, tot, lens, diam, pipes))

print("="*116)
print("СВОДКА ГНБ")
print("="*116)
for kls, cap, tot, lens, diam, pipes in sorted(rows, key=lambda x:x[1]):
    L = ", ".join(sorted(set(lens))) if lens else "?"
    print(f"\n{cap:<42} | КЛС {kls:<10} | {tot/1e6:>7,.2f} млн")
    print(f"   Кол-во из сметы: {L}")
    if diam: print(f"   Диаметры: {', '.join(sorted(set(diam)))}")
    for p in pipes[:4]:
        print(f"   труба: {p[0]:<66} {p[1]:>10} {p[2]}")

print("\n" + "="*116)
print("ИТОГО ПО ГНБ")
print("="*116)
tot=sum(r[2] for r in rows)
print(f"  Глав ГНБ (без дублей <1 млн): {len(rows)}")
print(f"  Сумма: {tot/1e6:,.2f} млн")

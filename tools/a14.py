# -*- coding: utf-8 -*-
"""Сметы: кабель, рекультивация, грунт — что внутри 430 млн."""
import zipfile, io, re, sys, collections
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

# по главам
print("="*112)
print("СУММЫ ПО ГЛАВАМ")
print("="*112)
chap_tot = collections.Counter()
for n,t,d in docs:
    for m in re.finditer(r'<Chapter Caption="([^"]{2,90})"[^>]*>(.*?)</Chapter>', d, re.S):
        cap = m.group(1).strip()
        # ищем TotalWithNP внутри
        s = sum(float(x.replace(",",".")) for x in re.findall(r'TotalCurr="([\d,\.]+)"', m.group(2)))
        chap_tot[cap] += s
for c,v in chap_tot.most_common(30):
    print(f"  {v/1e6:>8,.2f} млн | {c[:78]}")

print("\n"+"="*112)
print("КАБЕЛЬ В СМЕТАХ")
print("="*112)
cabs=[]
for n,t,d in docs:
    for m in re.finditer(r'<Position Caption="([^"]*[Кк]абель[^"]*)"([^>]*)>', d):
        cap=m.group(1); attrs=m.group(2)
        q=re.search(r'Quantity="([\d\.,]+)"',attrs)
        un=re.search(r'Units="([^"]*)"',attrs)
        inner_part=d[m.end():m.end()+900]
        pz=re.search(r'TotalCurr="([\d,\.]+)"',inner_part)
        cabs.append((cap[:100], q.group(1) if q else "?", un.group(1) if un else "?",
                     pz.group(1) if pz else "?"))
print(f"Позиций с 'кабель': {len(cabs)}")
for c in cabs[:22]:
    print(f"  {c[0][:70]:<70} {c[1]:>10} {c[2]:<6} {c[3]:>14}")

print("\n"+"="*112)
print("РЕКУЛЬТИВАЦИЯ / ГРУНТ")
print("="*112)
for kw in ["рекультив","карьерн","грунт растит","плодородн"]:
    tot=0; cnt=0
    for n,t,d in docs:
        for m in re.finditer(r'<Position Caption="([^"]*'+kw+r'[^"]*)"([^>]*)>', d, re.I):
            inner_part=d[m.end():m.end()+900]
            pz=re.search(r'TotalCurr="([\d,\.]+)"',inner_part)
            if pz:
                tot+=float(pz.group(1).replace(",",".")); cnt+=1
    print(f"  «{kw}»: {cnt} позиций, {tot/1e6:,.2f} млн")

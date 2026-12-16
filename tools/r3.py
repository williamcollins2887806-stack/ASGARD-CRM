# -*- coding: utf-8 -*-
"""Длина перехода = трос в ОСНОВНОЙ трубе. Плюс все трубы отдельно."""
import zipfile, io, re, sys
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

INV2KLS = {"088644":"КЛС1","088645":"КЛС6","088647":"КЛС10","088649":"КЛС3",
           "088666":"КЛС20","088669":"КЛС50","088670":"КЛС54"}

def num(s):
    if not s: return None
    m=re.search(r"ОКР\(\s*([\d\.,]+)\s*(?:/\s*([\d\.,]+))?", s)
    if not m:
        m=re.match(r"^\s*=?\s*([\d\.,]+)", s)
        if not m: return None
        return float(m.group(1).replace(",","."))
    a=float(m.group(1).replace(",","."))
    b=float(m.group(2).replace(",",".")) if m.group(2) else 1.0
    return a/b

rows=[]
for n in cand:
    inv=re.search(r"№(\d{6})", n)
    kls=INV2KLS.get(inv.group(1), n.split("/")[-1][:14])
    inner=zipfile.ZipFile(io.BytesIO(z.read(n)))
    data=inner.read("Data.xml").decode("cp1251","ignore")
    for m in re.finditer(r'<Chapter Caption="(Работы ГНБ[^"]*)"[^>]*>', data):
        cap=m.group(1)
        end=data.find('</Chapter>', m.end())
        body=data[m.end():end if end>0 else len(data)]
        tot=sum(float(x.replace(",",".")) for x in re.findall(r'Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"', body))
        if tot < 1e6: continue

        # трос в ОСНОВНОЙ трубе = длина перехода
        L=None; tro_s=0.0; cab=0.0; pipe=0.0; npos=0; skv=None
        for pm in re.finditer(r'<Position Caption="([^"]{5,400})"([^>]*)>', body):
            nm=pm.group(1)
            q=re.search(r'Quantity="([^"]*)"', pm.group(2))
            un=re.search(r'Units="([^"]*)"', pm.group(2))
            v=num(q.group(1) if q else "")
            if v is None: continue
            u=(un.group(1) if un else "")
            if "Трос для протяжки ВОЛС в основной" in nm:
                L=v*1000.0 if "км" in u else v
            if "Трос для протяжки" in nm: tro_s+=v*1000.0 if "км" in u else v
            if "Прокладка волоконно-оптических кабелей" in nm: cab+=v*100.0 if "100 м" in u else v
            if nm.startswith("Устройство закрытого подземного перехода"):
                pipe+=v; npos+=1
            if "с затяжкой двух труб" in nm:
                skv=(skv or 0)+v
        rows.append((kls,cap,L,npos,pipe,tro_s,cab,skv,tot))

print("="*118)
print("ПЕРЕХОДЫ ГНБ — ДЛИНА ОПРЕДЕЛЕНА ПО ТРОСУ В ОСНОВНОЙ ТРУБЕ")
print("="*118)
print(f"{'КЛС':<7}{'Переход':<26}{'L перех':>8}{'поз':>4}{'трубы':>8}{'трос об':>9}{'кабель':>8}{'скважина':>10}{'млн':>8}")
print("-"*118)
T=0; TP=0; TT=0; TC=0; TS=0
for k,cap,L,np_,pipe,tro,cab,skv,t in sorted(rows,key=lambda x:(x[0],str(x[1]))):
    print(f"{k:<7}{cap.replace('Работы ГНБ ','пер.'):<26}{(f'{L:,.0f}' if L else '?'):>8}{np_:>4}{pipe:>8,.0f}{tro:>9,.0f}{cab:>8,.0f}{(f'{skv:,.0f}' if skv else '-'):>10}{t/1e6:>8,.2f}")
    if L: T+=L
    TP+=pipe; TT+=tro; TC+=cab; TS+=t
print("-"*118)
print(f"{'ИТОГО':<33}{T:>8,.0f}{'':>4}{TP:>8,.0f}{TT:>9,.0f}{TC:>8,.0f}{'':>10}{TS/1e6:>8,.2f}")
print(f"\n  Переходов: {len(rows)}")
print(f"  Суммарная длина переходов: {T:,.0f} м = {T/1000:,.2f} км")
print(f"  Труб всего (осн+рез):     {TP:,.0f} м")

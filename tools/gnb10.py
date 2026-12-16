# -*- coding: utf-8 -*-
"""ПОС: ГНБ, футляры, трубы, переходы, глубина, бентонит."""
import fitz, re, sys
sys.stdout.reconfigure(encoding="utf-8")
d = fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf")

for kw in [r"горизонтально.?направленн", r"ГНБ", r"футляр", r"бентонит", r"буровой раствор",
           r"переход\w*\s+через"]:
    print("\n"+"="*106)
    print(f"### {kw}")
    print("="*106)
    n=0
    for i,p in enumerate(d):
        t=p.get_text().replace("\n"," ")
        for m in re.finditer(kw,t,re.I):
            s=max(0,m.start()-300)
            print(f"  [стр.{i+1}] {re.sub(r'\s+',' ',t[s:m.start()+700]).strip()[:820]}")
            n+=1
            break
        if n>=3: break
    if n==0: print("  —")

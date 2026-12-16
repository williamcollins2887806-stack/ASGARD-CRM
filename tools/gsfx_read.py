# -*- coding: utf-8 -*-
"""Читаю Data.xml gsfx в windows-1251, ищу кабель и материалы."""
import glob, os, re, sys, zipfile
sys.stdout.reconfigure(encoding="utf-8")

D = r"C:\Users\Nikita-ASGARD\Downloads\Сметы_x\Сметы"
cands = [f for f in glob.glob(os.path.join(D, "*.gsfx"))
         if os.path.basename(f).split()[1] == "5-1-1Р"]
print("КЛС1:", [os.path.basename(c) for c in cands])
if not cands:
    cands = [f for f in glob.glob(os.path.join(D, "*.gsfx"))
             if "5-1-1" in os.path.basename(f)]
    print("fallback:", [os.path.basename(c) for c in cands])
p = cands[0]

with zipfile.ZipFile(p) as z:
    data = z.read("Data.xml")
t = data.decode("cp1251", "ignore")
print(f"\nфайл: {os.path.basename(p)} | {len(t)} символов cp1251")

print("\n" + "=" * 104)
print("ПОИСК КАБЕЛЯ И МАТЕРИАЛОВ")
print("=" * 104)
for kw in ["кабел", "ВОК", "волоконн", "муфт", "лоток", "труб"]:
    hits = list(re.finditer(r".{0,110}" + kw + r".{0,150}", t, re.I))
    print(f"\n--- «{kw}»: {len(hits)}")
    seen = set()
    for m in hits[:6]:
        s = " ".join(m.group(0).split())
        if s[:60] in seen:
            continue
        seen.add(s[:60])
        print("   ", s[:260])

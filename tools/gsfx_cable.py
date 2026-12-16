# -*- coding: utf-8 -*-
"""Ищу кабель в .gsfx смете КЛС1."""
import glob, os, re, sys
import xml.etree.ElementTree as ET
sys.stdout.reconfigure(encoding="utf-8")

D = r"C:\Users\Nikita-ASGARD\Downloads\Сметы_x\Сметы"
files = glob.glob(os.path.join(D, "*.gsfx")) + glob.glob(os.path.join(D, "**", "*.gsfx"), recursive=True)
files = sorted(set(files))
print("gsfx файлов:", len(files))
for f in files[:6]:
    print("  ", os.path.basename(f))

target = [f for f in files if "5-1-1Р" in os.path.basename(f)]
print("\nКЛС1:", [os.path.basename(x) for x in target])
if not target:
    sys.exit("КЛС1 не найден")

p = target[0]
print("\nфайл:", os.path.basename(p), "|", os.path.getsize(p), "байт")

raw = open(p, "rb").read()
# определяем кодировку
enc = "utf-8"
if raw[:4] == b"\xff\xfe" or raw[:4] == b"\xfe\xff":
    enc = "utf-16"
elif raw[:3] == b"\xef\xbb\xbf":
    enc = "utf-8-sig"
print("кодировка:", enc)
txt = raw.decode(enc, "ignore")
print("длина текста:", len(txt))
print("начало:", txt[:300].replace("\n", " "))

print("\n" + "=" * 100)
print("УПОМИНАНИЯ КАБЕЛЯ")
print("=" * 100)
for m in list(re.finditer(r"[^<>]{0,100}(?:абел|ВОК|олоконн)[^<>]{0,160}", txt, re.I))[:20]:
    s = m.group(0).strip()
    if len(s) > 8:
        print("  ", s[:220])

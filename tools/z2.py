# -*- coding: utf-8 -*-
"""Извлечение текста из .doc (OLE Word) — utf-16."""
import sys, re
sys.stdout.reconfigure(encoding="utf-8")

F = r"C:\Users\Nikita-ASGARD\Downloads\_zak\Извещение. ЭТП ГПБ.doc"
raw = open(F, "rb").read()
s = raw.decode("utf-16-le", "ignore")
# чистим бинарный мусор: оставляем русские, цифры, знаки
clean = re.sub(r"[^\u0400-\u04FF0-9A-Za-zА-Яа-яёЁ\s.,;:!?%()\[\]/\"'«»\-–—+№\n\r\t]", " ", s)
clean = re.sub(r"[ \t]{2,}", " ", clean)
lines = [l.strip() for l in clean.split("\n")]
lines = [l for l in lines if len(l) > 3]
print(f"Строк: {len(lines)}\n")
print("="*104)
for l in lines:
    print(l[:200])

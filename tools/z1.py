# -*- coding: utf-8 -*-
"""Извещение о закупке: аванс, ОБС, сроки, условия участия."""
import sys
sys.stdout.reconfigure(encoding="utf-8")

F = r"C:\Users\Nikita-ASGARD\Downloads\_zak\Извещение. ЭТП ГПБ.doc"
raw = open(F, "rb").read()
print(f"Размер: {len(raw)} байт")

# .doc — пробуем извлечь текст
txt = None
try:
    import docx
    txt = "\n".join(p.text for p in docx.Document(F).paragraphs)
    print("Прочитан как docx")
except Exception as e:
    print(f"docx не смог: {e}")

if not txt or len(txt) < 500:
    # olefile / antiword
    for mod in ("olefile", "textract"):
        try:
            __import__(mod); print(f"есть {mod}")
        except ImportError:
            print(f"нет {mod}")
    # грубое извлечение utf-16 / cp1251
    for enc in ("utf-16-le", "cp1251", "koi8-r"):
        try:
            s = raw.decode(enc, "ignore")
            printable = sum(1 for ch in s if ch.isprintable() or ch in "\n\r\t")
            print(f"  {enc}: {printable/len(s)*100:.0f}% печатных, {len(s)} символов")
        except Exception:
            pass

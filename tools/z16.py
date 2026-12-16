# -*- coding: utf-8 -*-
"""ОБС: что разрешает, лимит существенности, режим счёта."""
import sys, re
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document
F=r"C:\Users\Nikita-ASGARD\Downloads\_zak\ТФ Дог ГСП  039 Договор субподряда.docx"
d=Document(F)
T="\n".join(p.text.strip() for p in d.paragraphs if p.text.strip())

print("="*106)
print("ОТДЕЛЬНЫЙ СЧЁТ (ОБС): РЕЖИМ, РАЗРЕШЁННЫЕ ПЛАТЕЖИ")
print("="*106)
for kw in [r"Отдельн\w+ (банковск\w+ )?сч[её]т", r"Приложение № ?9", r"целев\w+ расходован",
           r"перечень\w* платеж", r"зарплат", r"командировочн", r"лизинг"]:
    print(f"\n--- «{kw}» ---")
    n=0
    for m in re.finditer(kw, T, re.I):
        s=max(0,m.start()-250); e=min(len(T), m.start()+600)
        frag=re.sub(r"\s+"," ",T[s:e]).strip()
        print(f"  ...{frag[:750]}...")
        n+=1
        if n>=2: break
    if n==0: print("  —")

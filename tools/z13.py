# -*- coding: utf-8 -*-
"""ФКП (файл календарного плана) + ВОР — сроки и объёмы."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

for F,label in [(r"C:\Users\Nikita-ASGARD\Downloads\_zak\ФКП Этап 8.1.1.xlsx","ФКП"),
                (r"C:\Users\Nikita-ASGARD\Downloads\_zak\ВОР 8.1.1 Этап.xlsx","ВОР")]:
    print("\n"+"#"*106)
    print(f"# {label}")
    print("#"*106)
    wb=load_workbook(F, data_only=True)
    print(f"Листы: {wb.sheetnames}")
    for sh in wb.sheetnames:
        ws=wb[sh]
        print(f"\n--- «{sh}» {ws.max_row}×{ws.max_column} ---")
        for r in range(1, min(ws.max_row+1, 45)):
            vals=[]
            for c in range(1, min(ws.max_column+1, 12)):
                v=ws.cell(r,c).value
                if v is None: continue
                vals.append(str(v).replace("\n"," ")[:32])
            if vals: print(f"  r{r:>2}| " + " | ".join(vals)[:190])

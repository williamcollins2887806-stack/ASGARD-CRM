# -*- coding: utf-8 -*-
import os, sys, warnings
sys.stdout.reconfigure(encoding="utf-8")
warnings.filterwarnings("ignore")
from openpyxl import load_workbook

for path in [r"C:\Users\Nikita-ASGARD\Downloads\Затратная часть.xlsx",
             r"C:\Users\Nikita-ASGARD\Downloads\Затратная часть без субподряда.xlsx"]:
    print("\n" + "#" * 110)
    print("#", os.path.basename(path))
    print("#" * 110)
    wb = load_workbook(path, data_only=True)
    print("ЛИСТЫ:", wb.sheetnames)
    for sn in wb.sheetnames:
        ws = wb[sn]
        print(f"\n{'='*104}\nЛИСТ: {sn} | {ws.max_row} x {ws.max_column}\n{'='*104}")
        for r in range(1, min(ws.max_row + 1, 120)):
            cells = []
            for c in range(1, min(ws.max_column + 1, 18)):
                v = ws.cell(row=r, column=c).value
                if v is not None:
                    s = str(v).replace("\n", " ")
                    if len(s) > 26:
                        s = s[:26] + "…"
                    cells.append(s)
            if cells:
                print(f"R{r:<3} " + " | ".join(cells))

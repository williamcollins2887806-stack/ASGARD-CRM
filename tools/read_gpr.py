import os, sys, warnings
sys.stdout.reconfigure(encoding="utf-8")
warnings.filterwarnings("ignore")
from openpyxl import load_workbook

p = r"C:\Users\Nikita-ASGARD\Downloads\Сводная_ресурсы_ГПР2  ИТОГОВАЯ.xlsx"
wb = load_workbook(p, data_only=True)
print("ЛИСТЫ:", wb.sheetnames)
for sn in wb.sheetnames:
    ws = wb[sn]
    print(f"\n{'='*100}\nЛИСТ: {sn} | {ws.max_row} x {ws.max_column}\n{'='*100}")
    for r in range(1, min(ws.max_row + 1, 80)):
        cells = []
        for c in range(1, min(ws.max_column + 1, 16)):
            v = ws.cell(row=r, column=c).value
            if v is not None:
                s = str(v)
                if len(s) > 30: s = s[:30] + "…"
                cells.append(f"{s}")
        if cells:
            print(f"R{r:<3} " + " | ".join(cells))

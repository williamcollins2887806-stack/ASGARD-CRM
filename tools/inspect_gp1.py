import os, sys, warnings
sys.stdout.reconfigure(encoding="utf-8")
warnings.filterwarnings("ignore")
from openpyxl import load_workbook

EX = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\_сметы_гп\Сметы\смр\ексель"
f = sorted(x for x in os.listdir(EX) if x.endswith(".xlsx"))[0]
p = os.path.join(EX, f)
print("ФАЙЛ:", f)
wb = load_workbook(p, data_only=True)
ws = wb[wb.sheetnames[0]]
print("лист:", ws.title, "| размер:", ws.max_row, "x", ws.max_column)
print("\n=== строки 1-18, все колонки с непустыми значениями ===")
for r in range(1, 19):
    cells = []
    for c in range(1, 15):
        v = ws.cell(row=r, column=c).value
        if v is not None:
            cells.append(f"C{c}={str(v)[:44]}")
    if cells:
        print(f"R{r}: " + " ; ".join(cells))

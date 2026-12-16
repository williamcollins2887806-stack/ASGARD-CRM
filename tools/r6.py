# -*- coding: utf-8 -*-
"""Смотрим строку позиции ГНБ во всех колонках — найти количество."""
import sys, glob, warnings
warnings.filterwarnings("ignore")
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

D=r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\_сметы_гп\Сметы\смр\ексель"
f=[x for x in sorted(glob.glob(D+r"\*.xlsx")) if "5-1-1Р" in x][0]
wb=load_workbook(f, data_only=True)
ws=wb[wb.sheetnames[0]]

# найдём строку "Устройство закрытого подземного перехода"
for r in range(1, ws.max_row+1):
    for c in range(1,8):
        v=ws.cell(r,c).value
        if isinstance(v,str) and v.strip().startswith("Устройство закрытого подземного перехода"):
            print(f"СТРОКА {r}, слово в колонке {c}")
            for cc in range(1, 16):
                vv=ws.cell(r,cc).value
                if vv is not None:
                    print(f"   c{cc}: {repr(vv)[:150]}")
            print()
            break

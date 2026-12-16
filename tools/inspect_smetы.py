import os, sys, zipfile, re
sys.stdout.reconfigure(encoding="utf-8")

D = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\_сметы_гп\Сметы"

# 1. что такое .gsfx
gsfx = os.path.join(D, "40095059 1-1-1Р ИНВ.№088643 0004.gsfx")
if os.path.exists(gsfx):
    print("=== GSFX structure ===")
    with open(gsfx, "rb") as f:
        head = f.read(300)
    print(head[:200])
    print()
    try:
        z = zipfile.ZipFile(gsfx)
        print("это ZIP! файлы:")
        for i in z.infolist()[:20]:
            print(f"  {i.file_size:>8} {i.filename}")
    except Exception as e:
        print("не zip:", e)

print("\n\n=== пример xlsx-ресурсной сметы ===")
x = os.path.join(D, "смр", "ексель", "40089652 5-1-1Р ИНВ.№088644 0004 - Ресурсная смета (полная форма).xlsx")
print("существует:", os.path.exists(x))
if os.path.exists(x):
    from openpyxl import load_workbook
    wb = load_workbook(x, data_only=True)
    print("листы:", wb.sheetnames)
    ws = wb[wb.sheetnames[0]]
    print("размер:", ws.max_row, "x", ws.max_column)
    print("\nпервые 40 строк:")
    for row in ws.iter_rows(min_row=1, max_row=40, values_only=True):
        vals = [str(v)[:26] if v is not None else "" for v in row[:10]]
        line = " | ".join(vals).rstrip(" |")
        if line.strip():
            print(f"  {line}")

import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\xlsx_final.py"
s = open(p, encoding="utf-8").read()

old = """def line(wsx, row, label, who, values, fill=None, font=None, bold=False):
    wsx.cell(row=row, column=2, value=label).font = font or N_F
    wsx.cell(row=row, column=2).alignment = LEFT
    c3 = wsx.cell(row=row, column=3, value=who); c3.font = Font(size=7); c3.alignment = CEN
    tot = D("0")
    for j, (y, m) in enumerate(MONTHS):
        v = values.get((y, m), D("0")); tot += v
        cell = wsx.cell(row=row, column=4+j)
        if v:
            cell.value = float(v/M); cell.number_format = "#,##0.0"
            cell.font = font or N_F
        cell.border = BOX; cell.alignment = RIGHT
        if fill: cell.fill = PatternFill("solid", fgColor=fill)
    tc = wsx.cell(row=row, column=4+len(MONTHS), value=float(tot/M))"""

new = """def line(wsx, row, label, who, values, fill=None, font=None, bold=False):
    wsx.cell(row=row, column=2, value=label).font = font or N_F
    wsx.cell(row=row, column=2).alignment = LEFT
    c3 = wsx.cell(row=row, column=3, value=who); c3.font = Font(size=7); c3.alignment = CEN
    tot = sum((values.get((y, m), D("0")) for (y, m) in MONTHS), D("0"))
    for j, (y, m) in enumerate(MONTHS):
        v = values.get((y, m), D("0"))
        cell = wsx.cell(row=row, column=4+j)
        if v:
            cell.value = float(v/M); cell.number_format = "#,##0.0"
            cell.font = font or N_F
        cell.border = BOX; cell.alignment = RIGHT
        if fill: cell.fill = PatternFill("solid", fgColor=fill)
    tc = wsx.cell(row=row, column=4+len(MONTHS), value=float(tot/M))"""

assert old in s, "блок line не найден"
s = s.replace(old, new)
open(p, "w", encoding="utf-8").write(s)
print("ok")

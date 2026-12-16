import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\xlsx_final.py"
s = open(p, encoding="utf-8").read()

# убрать проверку из неверного места
s = s.replace('\nassert len(MONTHS) >= 22, "ось месяцев слишком короткая"', '')

# поставить после объявления MONTHS
old = 'def mk(y,m): return y*12+m'
new = ('assert len(MONTHS) >= 22, "ось месяцев слишком короткая"\n'
       'def mk(y,m): return y*12+m')
assert old in s
s = s.replace(old, new, 1)
open(p, "w", encoding="utf-8").write(s)
print("ok")

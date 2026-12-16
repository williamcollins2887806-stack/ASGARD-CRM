import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\report_svod.py"
s = open(p, encoding="utf-8").read()
s = s.replace(
    '"Что делать: не спорить о цифрах в целом, а разобрать четыре позиции — "',
    '"Что делать: не спорить обо всех цифрах сразу, а разобрать четыре позиции — "')
open(p, "w", encoding="utf-8").write(s)
print("ok:", "в целом" not in s)

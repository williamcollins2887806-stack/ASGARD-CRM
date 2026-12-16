import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\report_igor.py"
s = open(p, encoding="utf-8").read()

s = s.replace(
    'RES_SUB = n(C["res_sub"]); RES_NOSUB = n(C["res_nosub"])',
    'RES_SUB = n(RS["res_sub_20"]); RES_NOSUB = n(RS["res_nosub_20"])\n'
    'assert RES_SUB > 0 and RES_NOSUB > 0')

open(p, "w", encoding="utf-8").write(s)
print("ok")

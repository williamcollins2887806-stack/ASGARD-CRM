import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\gvr_xlsx1.py"
s = open(p, encoding="utf-8").read()

# в W1 используются строки "OR","GR","YE" и т.д. — заменим на реальные hex
MAPPING = {'"OR"': '"FBE5D6"', '"GR"': '"E2EFDA"', '"YE"': '"FFF2CC"',
           '"TL"': '"DDEBF7"', '"BL"': '"D9E2F3"', '"PU"': '"E4DFEC"',
           '"GY"': '"F2F2F2"'}
for old, new in MAPPING.items():
    s = s.replace(old, new)
open(p, "w", encoding="utf-8").write(s)
print("цвета заменены:", sum(1 for k in MAPPING if k in open(p, encoding='utf-8').read()))

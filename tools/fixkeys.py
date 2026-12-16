import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\full_real.py"
s = open(p, encoding="utf-8").read()
s = s.replace(
    '''for lbl, zp, pk in [("ЗП 12 000, аренда ×2,2", D("12000"), D("2.2")),
                    ("ЗП 15 000, аренда ×2,5", D("15000"), D("2.5"))]:''',
    '''for lbl, zp, pk in [("БАЗА: ЗП 12 000, аренда ×2,2", D("12000"), D("2.2")),
                    ("ЖЁСТКО: ЗП 15 000, аренда ×2,5", D("15000"), D("2.5"))]:''')
s = s.replace('base = "ЗП 12 000, аренда ×2,2"', 'base = "БАЗА: ЗП 12 000, аренда ×2,2"')
s = s.replace('hard = "ЗП 15 000, аренда ×2,5"', 'hard = "ЖЁСТКО: ЗП 15 000, аренда ×2,5"')
open(p, "w", encoding="utf-8").write(s)
print("ok")

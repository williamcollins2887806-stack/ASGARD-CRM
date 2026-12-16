import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\cashgap2.py"
s = open(p, encoding="utf-8").read()

s = s.replace(
    'print(f"  Дефицит: {best_av-best_need:+,.1f} млн")',
    'print(f"  Дефицит: {(best_av-best_need)/M:+,.1f} млн")')
s = s.replace(
    'print(f"  Дефицит: {B_NET-TOT_ALL:+,.1f} млн")',
    'print(f"  Дефицит: {(B_NET-TOT_ALL)/M:+,.1f} млн")')
s = s.replace(
    'print(f"  Дефицит: {C_NET-TOT_ALL:+,.1f} млн")',
    'print(f"  Дефицит: {(C_NET-TOT_ALL)/M:+,.1f} млн")')
s = s.replace(
    'print(f"    ОСТАТОК на 1 марта:                {ost2-jan/M:>+10,.1f}")',
    'print(f"    ОСТАТОК на 1 марта:                {(ost2-jan)/M:>+10,.1f}")')

open(p, "w", encoding="utf-8").write(s)
print("ok")

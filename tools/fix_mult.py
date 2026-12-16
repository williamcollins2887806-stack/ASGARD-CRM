import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\report_marza.py"
s = open(p, encoding="utf-8").read()

s = s.replace(
    '''      [["ГНБ", ml(GC), ml(GP), ml(IG), f"×{money(IG / GP)}"],
       ["Зимник", ml(ZC), ml(ZP), ml(IZ), f"×{money(IZ / ZP)}"],
       ["ИТОГО", ml(TOT_COST), ml(TOT_PRICE), "890,0", f"×{money(D('890000000') / TOT_PRICE)}"]],''',
    '''      [["ГНБ", ml(GC), ml(GP), ml(IG), f"×{(IG / GP):.1f}"],
       ["Зимник", ml(ZC), ml(ZP), ml(IZ), f"×{(IZ / ZP):.1f}"],
       ["ИТОГО", ml(TOT_COST), ml(TOT_PRICE), "890,0", f"×{(D('890000000') / TOT_PRICE):.1f}"]],''')

s = s.replace(
    '''T_(f"Проходка не 4 778 м, а {money(n(MR['gnb']['need_cost'])/GC*D('4778'))} м — "
   f"в {money(n(MR['gnb']['need_cost'])/GC)} раза больше, чем в ПОС табл. 8.5", 9)
T_(f"Установок не 2, а {money(n(MR['gnb']['need_cost'])/GC*D('2'))} одновременно", 9)''',
    '''T_(f"Проходка не 4 778 м, а {money(n(MR['gnb']['need_cost'])/GC*D('4778'))} м — "
   f"в {(n(MR['gnb']['need_cost'])/GC):.1f} раза больше, чем в ПОС табл. 8.5", 9)
T_(f"Установок не 2, а {money(n(MR['gnb']['need_cost'])/GC*D('2'))} одновременно", 9)''')

open(p, "w", encoding="utf-8").write(s)
print("ok, ×2.1:", s.count(':0.1f'), "format применён")

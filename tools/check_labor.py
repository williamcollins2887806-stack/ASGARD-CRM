import json, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
L = json.load(open(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_lsr2.json", encoding="utf-8"))
agg = {}
for x in L["labor"]:
    agg.setdefault(x["code"], D("0"))
    agg[x["code"]] += D(x["chel_h"])
print("Трудоёмкость по расценкам:")
tot = D("0")
for k, v in sorted(agg.items(), key=lambda t: -t[1]):
    print(f"  {k:<18} {v:>12,.0f}")
    tot += v
print(f"  {'ИТОГО':<18} {tot:>12,.0f}")
pos = D("193739")
print()
print(f"ПОС табл. 7.1:              {pos:>12,.0f} чел-ч")
print(f"Разрыв:                     {pos-tot:>12,.0f} чел-ч = {(pos-tot)/pos*100:.1f}%")
print()
print("Где разрыв: работы, которые в ПОС входят в трудоёмкость, а у меня идут")
print("по калькуляции (без чел-ч в смете ФЕР):")
print("  - ледовые переправы (калькуляция, 10 шт)")
print("  - съезды к переправам")
print("  - ВЗиС: монтаж вагон-домиков, обустройство баз")
print("  - перебазировка техники (своим ходом + погрузка)")
print("  - ПНР (отдельный раздел)")
print("  - рекультивация: часть работ ручная")

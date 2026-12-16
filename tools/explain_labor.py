import sqlite3, sys, json
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

L = json.load(open(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_lsr2.json", encoding="utf-8"))
n = lambda v: D(str(v))
Q2 = lambda x: D(x).quantize(D("0.01"))

print("=" * 100)
print("РАЗЛОЖЕНИЕ ТРУДОЁМКОСТИ: рабочие vs машинисты")
print("=" * 100)

# моя смета: разложить по типам
work_l = D("0"); mach_l = D("0")
for x in L["labor"]:
    if "Машинисты" in x["name"]:
        mach_l += n(x["chel_h"])
    else:
        work_l += n(x["chel_h"])
print(f"\nВ МОЕЙ СМЕТЕ:")
print(f"  рабочие:    {work_l:>12,.0f} чел-ч")
print(f"  машинисты:  {mach_l:>12,.0f} чел-ч")
print(f"  ИТОГО:      {work_l+mach_l:>12,.0f} чел-ч")
print(f"\nВ ПОС табл. 7.1:")
print(f"  рабочие:    {D('70583'):>12,.0f} чел-ч")
print(f"  машинисты:  {D('118248'):>12,.0f} чел-ч")
print(f"  ИТОГО:      {D('193739'):>12,.0f} чел-ч")
print(f"\nРАЗРЫВ:")
print(f"  рабочие:    {D('70583')-work_l:>12,.0f} чел-ч ({(D('70583')-work_l)/D('70583')*100:>5.1f}%)")
print(f"  машинисты:  {D('118248')-mach_l:>12,.0f} чел-ч ({(D('118248')-mach_l)/D('118248')*100:>5.1f}%)")

print("\n" + "=" * 100)
print("СКОЛЬКО ДОБАВЯТ НОРМЫ, КОТОРЫЕ Я НЕ ПРИМЕНИЛ")
print("=" * 100)

# --- ПНР: измерения ВОЛС по ФЕРм 10-06-013
r = c.execute("""SELECT code,name,unit FROM rates WHERE code='10-06-013-29' AND base_type='ФЕРм-2020'""").fetchone()
lab = c.execute("""SELECT qty_per_unit FROM resources WHERE work_code='10-06-013-29'
                   AND work_base_type='ФЕРм-2020' AND resource_type='labor'
                   AND resource_code LIKE '1-%'""").fetchone()
mch = c.execute("""SELECT qty_per_unit FROM resources WHERE work_code='10-06-013-29'
                   AND work_base_type='ФЕРм-2020' AND resource_type='labor_machinists'""").fetchone()
# измерение на смонтированном участке: 1 измерение на участок между муфтами = 80 участков
PNR_IZM = D("80")
print(f"\n1. ПНР измерения ВОЛС (ФЕРм 10-06-013-29, {r['unit']})")
print(f"   норма: рабочих {lab['qty_per_unit']} + машинистов {mch['qty_per_unit']} чел-ч на измерение")
print(f"   объём: {PNR_IZM} усилительных участков (80 муфт → 80 участков)")
print(f"   даст:   рабочих {D(str(lab['qty_per_unit']))*PNR_IZM:,.0f} + маш {D(str(mch['qty_per_unit']))*PNR_IZM:,.0f} = "
      f"{(D(str(lab['qty_per_unit']))+D(str(mch['qty_per_unit'])))*PNR_IZM:,.0f} чел-ч")

# --- ВЗиС: установка блоков 10-02-050
lab2 = c.execute("""SELECT qty_per_unit FROM resources WHERE work_code='10-02-050-01'
                    AND work_base_type='ФЕР-2020' AND resource_type='labor'
                    AND resource_code LIKE '1-%'""").fetchone()
mch2 = c.execute("""SELECT qty_per_unit FROM resources WHERE work_code='10-02-050-01'
                    AND work_base_type='ФЕР-2020' AND resource_type='labor_machinists'""").fetchone()
# вагон-домики: 16 шт жилых + конторы/столовые. Объём одного ~50 м3 (10×2,5×2)
BLOCKS_M3 = D("26") * D("50")   # 26 блоков × 50 м3
units = BLOCKS_M3 / D("10")
print(f"\n2. ВЗиС: установка блок-контейнеров (ФЕР 10-02-050-01, м³)")
print(f"   норма: рабочих {lab2['qty_per_unit']} + машинистов {mch2['qty_per_unit']} чел-ч на 10 м³")
print(f"   объём: 26 блоков × 50 м³ = {BLOCKS_M3} м³ = {units} единиц")
print(f"   даст:   рабочих {D(str(lab2['qty_per_unit']))*units:,.0f} + маш {D(str(mch2['qty_per_unit']))*units:,.0f} = "
      f"{(D(str(lab2['qty_per_unit']))+D(str(mch2['qty_per_unit'])))*units:,.0f} чел-ч")

# --- ледовые переправы: норм нет, но есть ФЕР на снег
print(f"\n3. Ледовые переправы / намораживание льда")
print(f"   норм ФЕР НЕТ — проверено по всем 16 базам ФСБН (0 результатов)")
print(f"   ОСТАЁТСЯ КАЛЬКУЛЯЦИЕЙ — это обоснованно")

# --- перебазировка
print(f"\n4. Перебазировка техники")
print(f"   норм ФЕР НЕТ и НЕ ДОЛЖНО БЫТЬ: это глава 9 ССР (прочие затраты),")
print(f"   а не СМР. Считается расчётом по 421/пр п. 179-183 и приказу 521/пр.")
print(f"   ОСТАЁТСЯ КАЛЬКУЛЯЦИЕЙ — это методически верно")

print("\n" + "=" * 100)
print("ИТОГ: сколько добавят нормы ПНР + ВЗиС")
print("=" * 100)
add_l = D(str(lab['qty_per_unit']))*PNR_IZM + D(str(lab2['qty_per_unit']))*units
add_m = D(str(mch['qty_per_unit']))*PNR_IZM + D(str(mch2['qty_per_unit']))*units
print(f"  рабочих:   +{add_l:>10,.0f} чел-ч  → станет {work_l+add_l:,.0f}")
print(f"  машинисты: +{add_m:>10,.0f} чел-ч  → станет {mach_l+add_m:,.0f}")
print(f"  ИТОГО:     +{add_l+add_m:>10,.0f} чел-ч  → станет {work_l+mach_l+add_l+add_m:,.0f}")
print(f"\n  Разрыв с ПОС был: {D('193739')-(work_l+mach_l):,.0f}")
print(f"  Разрыв станет:    {D('193739')-(work_l+mach_l+add_l+add_m):,.0f}")

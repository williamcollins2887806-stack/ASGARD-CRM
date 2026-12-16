import sqlite3, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=" * 90)
print("РАЗБОР: почему трудоёмкость по расценкам (111 тыс.) ниже ПОС (194 тыс.)")
print("=" * 90)

# 1. Проверим, какие работы в ПОС есть, а в смете идут по калькуляции
print("\n1. Работы, которых НЕТ в смете ФЕР (идут по калькуляции):")
CALC = [
    ("Ледовые переправы, намораживание 10 шт",
     "ПОС п. 8.6: намораживание из привозной воды, забор с 8 водотоков, "
     "мотопомпы СНП 50/80 и СНП 75/100, дождевание в мороз"),
    ("Съезды к ледовым переправам", "ПОС п. 8.6"),
    ("ВЗиС: обустройство 3 комплексов + ПБВХ",
     "ПОС табл. 5.3: контора 5 шт, диспетчерская 1, гардеробные 15, душевые 4, "
     "столовая 1, медпункт 1, уборные 2, сушилки, помещения обогрева — монтаж и демонтаж"),
    ("Перебазировка техники 89 единиц",
     "ПОС п. 4: ж/д ст. Карская + 52 км до ВЗиС + 29 км до объекта, погрузка/разгрузка"),
    ("ПНР: измерения ВОЛС",
     "ПОС п. 8.9 и п. 8.5.4: измерения на всех этапах, рефлектометрия, "
     "протоколы. Отдельный раздел"),
    ("Демонтаж ВЗиС и рекультивация площадок",
     "ПОС табл. 3.1: «демонтаж и рекультивация» для ПБВХ, ВЗиС №1, ВЗиС №2"),
]
for name, why in CALC:
    print(f"   · {name}")
    print(f"     {why[:100]}")

# 2. Проверим расход труда в ключевых расценках на 1000 единиц
print("\n2. Проверка норм труда в расценках (чел-ч на единицу):")
CODES = ["01-02-089-06", "01-01-005-02", "23-01-001-01", "01-01-034-02",
         "01-02-001-01", "10-06-048-05", "25-10-001-01", "25-10-001-16",
         "10-06-015-08", "01-02-040-02", "01-02-027-01"]
for code in CODES:
    for bt in ("ФЕР-2020", "ФЕРм-2020"):
        r = c.execute("SELECT name,unit FROM rates WHERE code=? AND base_type=?", (code, bt)).fetchone()
        if not r: continue
        l = c.execute("""SELECT qty_per_unit FROM resources WHERE work_code=? AND work_base_type=?
                         AND resource_type='labor' AND resource_code LIKE '1-%'""", (code, bt)).fetchone()
        m = c.execute("""SELECT qty_per_unit FROM resources WHERE work_code=? AND work_base_type=?
                         AND resource_type='labor_machinists'""", (code, bt)).fetchone()
        lv = D(str(l["qty_per_unit"])) if l else D("0")
        mv = D(str(m["qty_per_unit"])) if m else D("0")
        print(f"   {code:<14} {r['unit']:<11} рабочих {lv:>8} + машинисты {mv:>7} = {lv+mv:>8} чел-ч | {r['name'][:44]}")
        break

# 3. Пересчёт: сколько должно быть по нормам на наши объёмы
print("\n3. Пересчёт трудоёмкости по нормам на фактические объёмы:")
V_TR = D("145") * 1000 * D("1.2") * D("1.3")
V_SAND = D("145") * 1000 * D("1.2") * D("0.2")
ITEMS = [
    ("01-02-089-06", V_TR / 1000, "рыхление клин-молотом"),
    ("01-01-005-02", V_TR / 1000, "разработка траншеи"),
    ("23-01-001-01", V_SAND / 10, "песчаная постель"),
    ("01-01-034-02", V_TR / 1000, "засыпка"),
    ("01-02-001-01", V_TR / 1000, "уплотнение"),
    ("10-06-048-05", D("160.182"), "прокладка ВОК"),
    ("25-10-001-01", D("16"), "ГНБ 30 м"),
    ("25-10-001-16", D("4268"), "ГНБ добавка"),
    ("10-06-015-08", D("661"), "КИП"),
    ("01-02-040-02", D("8650.32"), "посев трав"),
    ("01-02-027-01", D("865.032"), "планировка"),
]
tot_l = D("0"); tot_m = D("0")
for code, qty, label in ITEMS:
    for bt in ("ФЕР-2020", "ФЕРм-2020"):
        l = c.execute("""SELECT qty_per_unit FROM resources WHERE work_code=? AND work_base_type=?
                         AND resource_type='labor' AND resource_code LIKE '1-%'""", (code, bt)).fetchone()
        if not l: continue
        m = c.execute("""SELECT qty_per_unit FROM resources WHERE work_code=? AND work_base_type=?
                         AND resource_type='labor_machinists'""", (code, bt)).fetchone()
        lv = D(str(l["qty_per_unit"])) * qty
        mv = D(str(m["qty_per_unit"])) * qty if m else D("0")
        tot_l += lv; tot_m += mv
        print(f"   {code:<14} {label:<26} рабочие {lv:>10,.0f} + маш {mv:>8,.0f}")
        break
print(f"   {'ИТОГО':<14} {'':<26} рабочие {tot_l:>10,.0f} + маш {tot_m:>8,.0f} = {tot_l+tot_m:,.0f}")
print(f"\n   ПОС табл. 7.1: рабочие 70 583 + машинисты 118 248 = 193 739")
print(f"   Мои нормы:     рабочие {tot_l:,.0f} + машинисты {tot_m:,.0f} = {tot_l+tot_m:,.0f}")
print(f"   Разрыв по рабочим:     {D('70583')-tot_l:>10,.0f} ({(D('70583')-tot_l)/D('70583')*100:>5.1f}%)")
print(f"   Разрыв по машинистам:  {D('118248')-tot_m:>10,.0f} ({(D('118248')-tot_m)/D('118248')*100:>5.1f}%)")

import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=" * 100)
print("ЕСТЬ ЛИ НОРМЫ? Проверяю по всем 16 базам ФСНБ")
print("=" * 100)

def search(label, pats):
    print(f"\n### {label}")
    found = False
    for bt in ("ФЕР-2020", "ФЕРм-2020", "ФЕРп-2020", "ФЕРр-2020",
               "ГЭСН-2022", "ГЭСНм-2022", "ГЭСНп-2022", "ГЭСНр-2022"):
        for pat in pats:
            rows = c.execute("""SELECT code, name, unit FROM rates
                                WHERE base_type=? AND name LIKE ? LIMIT 4""", (bt, pat)).fetchall()
            for r in rows:
                print(f"   {bt:<12} {r['code']:<16} {r['unit']:<12} {r['name'][:62]}")
                found = True
    if not found:
        print("   НЕ НАЙДЕНО ни в одной базе")

search("1. ЛЕДОВЫЕ ПЕРЕПРАВЫ", ["%ледов%переправ%", "%переправ%лед%"])
search("2. НАМОРАЖИВАНИЕ ЛЬДА", ["%наморажив%", "%наморож%"])
search("3. АВТОЗИМНИКИ", ["%автозим%", "%зимник%"])
search("4. ВРЕМЕННЫЕ ЗДАНИЯ И СООРУЖЕНИЯ", ["%временн%здан%", "%вагон%дом%", "%блок%контейнер%"])
search("5. ПЕРЕБАЗИРОВКА", ["%перебазиров%", "%передислокац%"])
search("6. ПНР ВОЛС / ИЗМЕРЕНИЯ", ["%волоконно%", "%оптическ%измерен%", "%затухан%"])
search("7. СНЕЖНАЯ НАСЫПЬ", ["%снежн%насып%", "%насып%снег%"])

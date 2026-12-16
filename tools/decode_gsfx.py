import os, sys, zipfile, re
sys.stdout.reconfigure(encoding="utf-8")

D = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\_сметы_гп\Сметы"

def decode_gsfx(p):
    z = zipfile.ZipFile(p)
    raw = z.read("Data.xml")
    # Data.xml в windows-1251
    txt = raw.decode("cp1251", errors="replace")
    return txt

p = os.path.join(D, "смр", "40089652 5-1-1Р ИНВ.№088644 0004.gsfx")
txt = decode_gsfx(p)

print("=" * 110)
print("ПОДПИСАНТЫ И РЕКВИЗИТЫ СМЕТЫ")
print("=" * 110)
# GsDocSignatures блок
m = re.search(r"<GsDocSignatures>(.*?)</GsDocSignatures>", txt, re.S)
if m:
    block = m.group(1)
    for item in re.findall(r'<Item[^>]*Caption="([^"]*)"[^>]*Value="([^"]*)"[^>]*/?>', block):
        cap, val = item
        print(f"  {cap:<46} {val[:90]}")
    # вложенные
    for item in re.findall(r'<Item Caption="([^"]*)" ID="\d+"\s*/>', block):
        print(f"  {item:<46} (пусто)")

print("\n" + "=" * 110)
print("БАЗА И ДАТЫ ЦЕН")
print("=" * 110)
for pat in (r'RegionName="([^"]*)"', r'BaseType="([^"]*)"',
            r'BasePriceDate="([^"]*)"', r'CurrPriceDate="([^"]*)"'):
    m = re.search(pat, txt)
    print(f"  {pat.split('=')[0]:<18} {m.group(1) if m else '—'}")

print("\n" + "=" * 110)
print("ЕСТЬ ЛИ ЗИМНИК / ГНБ В СМЕТАХ? (проверяю позиции)")
print("=" * 110)
for kw in ("автозим", "зимн", "снег", "бурен", "ГНБ", "прокол", "футляр"):
    cnt = txt.lower().count(kw.lower())
    print(f"  {kw:<12} встречается {cnt} раз")

print("\n" + "=" * 110)
print("ПЕРВЫЕ ПОЗИЦИИ СМЕТЫ (шифры норм)")
print("=" * 110)
codes = re.findall(r'(?:ГЭСН|ФЕР|ГESN)[\w\-\.]*', txt)
for c in codes[:20]:
    print(f"  {c}")

print("\n" + "=" * 110)
print("ИНДЕКСЫ (какие применены)")
print("=" * 110)
m = re.search(r"<Indexes[^>]*>(.*?)</Indexes>", txt, re.S)
if m:
    print(m.group(1)[:800])
else:
    for pat in (r'<Indexes[^>]*/>', r'Indexes[^>]*'):
        for x in re.findall(pat, txt)[:5]:
            print(" ", x[:160])

import os, sys, zipfile, json
sys.stdout.reconfigure(encoding="utf-8")

D = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\_сметы_гп\Сметы"
p = os.path.join(D, "смр", "40089652 5-1-1Р ИНВ.№088644 0004.gsfx")
z = zipfile.ZipFile(p)
props = z.read("Properties.txt").decode("cp1251", errors="replace")
print("=" * 100)
print("PROPERTIES.TXT полностью")
print("=" * 100)
print(props)

data = z.read("Data.xml").decode("utf-8", errors="replace")
print("\n" + "=" * 100)
print("ПЕРВЫЕ 2500 СИМВОЛОВ DATA.XML")
print("=" * 100)
print(data[:2500])

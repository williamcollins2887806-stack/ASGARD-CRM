"""Проверка: правки ТВ-клиента реально попали в release-бандл APK.

Бандл собран Hermes (байткод), поэтому кодировки разные:
  * латинские идентификаторы (spot-rail, maxWidth) лежат в UTF-8;
  * кириллица — в строковой таблице UTF-16LE.
Искать только UTF-8 нельзя: тест упадёт на здоровой сборке. Проверяем обе.
"""
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = sys.argv[1] if len(sys.argv) > 1 else "public/asgard-ting-tv.apk"
z = zipfile.ZipFile(apk)
raw = z.read("assets/index.android.bundle")
abis = sorted({n.split("/")[1] for n in z.namelist() if n.startswith("lib/")})
z.close()


def present(text):
    return text.encode("utf-8") in raw or text.encode("utf-16-le") in raw


print("ABI:", abis)
print("размер бандла:", len(raw), "байт,", "Hermes" if raw[:4].hex() == "c61fbc03" else "JS")

checks = [
    ("режим spot-rail", "spot-rail"),
    ("maxWidth карточки", "maxWidth"),
    ("экран входа", "Войти в Тинг"),
    ("поле кода комнаты", "Код комнаты"),
    ("экран подключения", "Подключаемся"),
    ("подсказка без логина", "Без логина CRM"),
]
failed = []
for label, needle in checks:
    ok = present(needle)
    print(f"  {label:24} {'есть' if ok else 'НЕТ'}")
    if not ok:
        failed.append(label)

print()
if failed:
    print("ПРОВАЛ:", ", ".join(failed))
    sys.exit(1)
print("PASS: все правки ТВ-клиента в release-бандле")

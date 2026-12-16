# -*- coding: utf-8 -*-
"""Собираю все файлы Игоря в одну папку с понятными именами."""
import os, shutil, sys
sys.stdout.reconfigure(encoding="utf-8")

SRC = [
    # (источник, новое имя)
    (r"C:\Users\Nikita-ASGARD\Downloads\Затратная часть.xlsx",
     "01_Калькуляция_Игоря_С_субподрядом.xlsx"),
    (r"C:\Users\Nikita-ASGARD\Downloads\Затратная часть без субподряда.xlsx",
     "02_Калькуляция_Игоря_БЕЗ_субподряда.xlsx"),
    (r"C:\Users\Nikita-ASGARD\Downloads\Сводная_ресурсы_ГПР2  ИТОГОВАЯ.xlsx",
     "03_Сводная_ресурсы_ГПР2.xlsx"),
    (r"C:\Users\Nikita-ASGARD\Downloads\Схема движения колонн(1).pdf",
     "04_РД_Том6.1_лист41_Схема_движения_колонн.pdf"),
    (r"C:\Users\Nikita-ASGARD\Downloads\Сметы.zip",
     "05_Сметы_Газпром_86шт_этап_8.1.1.zip"),
    (r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\РД.zip",
     "06_РД_архив_этап_8.1.1_85МБ.zip"),
    (r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf",
     "07_ПОС_Том5.1_242стр.pdf"),
    (r"C:\Users\Nikita-ASGARD\Downloads\прил 1 к КП 11 402 от 091126.pdf",
     "08_КП_11-402_приложение_1.pdf"),
    (r"C:\Users\Nikita-ASGARD\Downloads\прил 2 к КП 11 402 от 091126 (1).pdf",
     "09_КП_11-402_приложение_2_расчёт_цены.pdf"),
    (r"C:\Users\Nikita-ASGARD\Downloads\ГСП  Северо-Запад КП.pdf",
     "10_ГСП_Северо-Запад_КП.pdf"),
    (r"C:\Users\Nikita-ASGARD\Downloads\АМС-40-2ПЛ_схема.pdf",
     "11_АМС-40-2ПЛ_схема.pdf"),
    (r"C:\Users\Nikita-ASGARD\Downloads\бованенково.txt",
     "12_заметки_бованенково.txt"),
]

DST = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники"
os.makedirs(DST, exist_ok=True)

print("=" * 100)
print("СБОРКА ПАПКИ ИСХОДНИКОВ")
print("=" * 100)
print(f"куда: {DST}\n")
ok = 0
for src, name in SRC:
    if not os.path.exists(src):
        print(f"  НЕТ: {src}")
        continue
    dst = os.path.join(DST, name)
    if os.path.abspath(src) != os.path.abspath(dst):
        hdr = open(src, "rb").read(4)
        shutil.copy2(src, dst)
        hdr2 = open(dst, "rb").read(4)
        assert hdr == hdr2, f"копия испорчена: {name}"
    sz = os.path.getsize(dst)
    print(f"  {sz/1024/1024:>8,.2f}MB  {name}")
    ok += 1
print(f"\nскопировано: {ok} из {len(SRC)}")

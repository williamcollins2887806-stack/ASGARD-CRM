# -*- coding: utf-8 -*-
"""Полный разбор кабеля: марка, кол-во, цена, сумма по всем сметам."""
import glob, os, re, sys, zipfile
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D

D_ = r"C:\Users\Nikita-ASGARD\Downloads\Сметы_x\Сметы"
rows = []
for p in sorted(glob.glob(os.path.join(D_, "*.gsfx"))):
    try:
        with zipfile.ZipFile(p) as z:
            t = z.read("Data.xml").decode("cp1251", "ignore")
    except Exception:
        continue
    for m in re.finditer(r'<Position\s+Caption="([^"]*)"[^>]*Code="(С113-368634-С|С113-469340-С|С113-469995-С)"[^>]*Quantity="([\d.,]+)"[^>]*>', t):
        cap, code, qty = m.group(1), m.group(2), m.group(3)
        seg = t[m.end():m.end() + 1400]
        price = re.search(r'MT="([\d.,]+)"', seg)
        total = re.search(r'TotalCurr="([\d.,]+)"', seg)
        rows.append((os.path.basename(p)[:32], code, qty.replace(",", "."),
                     price.group(1) if price else "?", total.group(1) if total else "?"))

print("=" * 116)
print("КАБЕЛЬ В СМЕТАХ ГАЗПРОМА — ВСЕ ПОЗИЦИИ")
print("=" * 116)
print(f"{'смета':<34}{'марка':<24}{'кол-во, м':>12}{'цена, ₽/м':>14}{'сумма, ₽':>18}")
print("-" * 104)
MQ = {"С113-368634-С": "48 волокон", "С113-469340-С": "72 волокна", "С113-469995-С": "96 волокон"}
sq = D("0"); st = D("0"); n = 0
for f, code, qty, price, total in rows:
    print(f"{f:<34}{MQ[code]:<24}{qty:>12}{price:>14}{total:>18}")
    try:
        sq += D(qty); st += D(total.replace(",", ".").replace(" ", "")); n += 1
    except Exception:
        pass
print("-" * 104)
print(f"{'ИТОГО':<34}{n:>3} поз.      {sq:>12,.0f}{'':>14}{st:>18,.2f}")
print(f"\nСредняя цена за метр: {st/sq:,.2f} ₽/м" if sq else "")

print("\n" + "=" * 116)
print("СРАВНЕНИЕ С МОЕЙ СМЕТОЙ")
print("=" * 116)
print(f"  Кабель по сметам ГП:   {st:,.0f} ₽ за {sq:,.0f} м = {st/sq:,.0f} ₽/м")
print(f"  В моей смете:            68 877 400 ₽ за 160 182 м = 430 ₽/м")
print(f"  Разница:                 {st - D('68877400'):,.0f} ₽ = "
      f"{(st/D('68877400')):.2f} раза дороже")
print()
print("  Почему: у ГП марка ОПН-ДА2 — бронированный, с 48–96 волокнами,")
print("  цена 640–667 ₽/м. У меня заложено 430 ₽/м — это дешевле рынка.")
print("  Значит моя смета по кабелю занижена, а не завышена.")

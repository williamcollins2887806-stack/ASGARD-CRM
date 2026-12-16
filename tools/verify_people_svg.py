"""Финальная проверка people-filled.svg как самостоятельного файла."""
import xml.etree.ElementTree as ET
from pathlib import Path

p = Path(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\public\assets\icons\people-filled.svg")
root = ET.parse(str(p)).getroot()
ns = "{http://www.w3.org/2000/svg}"

print("файл:", p.name, p.stat().st_size, "байт")
print("viewBox:", root.get("viewBox"))
print("width/height:", root.get("width"), root.get("height"))

paths = root.findall(f".//{ns}path")
print("path-элементов:", len(paths))
for i, e in enumerate(paths):
    d = e.get("d") or ""
    print(f"  {i+1}: {len(d)} симв, контуров {d.count('M')}, "
          f"fill={e.get('fill')}, fill-rule={e.get('fill-rule')}")

# Ни одного внешнего ресурса быть не должно
raw = p.read_text(encoding="utf-8")
for bad in ("clip-path", "xlink", "href=", "<image", "url("):
    print(f"  внешняя ссылка «{bad}»:", "ЕСТЬ — плохо" if bad in raw else "нет")
print("U+FFFD:", raw.count("\ufffd"))

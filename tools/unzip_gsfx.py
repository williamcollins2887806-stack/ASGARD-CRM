# -*- coding: utf-8 -*-
"""Точное имя файла КЛС1 + распаковка + поиск кабеля."""
import glob, os, re, sys, zipfile
sys.stdout.reconfigure(encoding="utf-8")

D = r"C:\Users\Nikita-ASGARD\Downloads\Сметы_x\Сметы"
cands = [f for f in glob.glob(os.path.join(D, "*.gsfx")) if "5-1-1" in os.path.basename(f)]
print("кандидаты:", [os.path.basename(c) for c in cands])
if not cands:
    sys.exit("нет")
p = cands[0]
print("выбран:", repr(os.path.basename(p)))

OUT = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_gsfx1"
os.makedirs(OUT, exist_ok=True)
try:
    with zipfile.ZipFile(p) as z:
        print("\nсодержимое:")
        for i in z.infolist():
            print(f"  {i.filename:<36}{i.file_size:>10}")
        z.extractall(OUT)
except zipfile.BadZipFile as e:
    print("не zip:", e)
    sys.exit(1)

for f in sorted(os.listdir(OUT)):
    fp = os.path.join(OUT, f)
    if not os.path.isfile(fp):
        continue
    raw = open(fp, "rb").read()
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        enc = "utf-16"
    else:
        enc = "utf-8"
    t = raw.decode(enc, "ignore")
    print(f"\n{'='*100}\n{f} — {len(raw)} байт ({enc})\n{'='*100}")
    if len(t) < 2500:
        print(t[:2000])
    else:
        print(t[:900])
        print("\n--- упоминания кабеля ---")
        seen = set()
        for m in list(re.finditer(r".{0,100}(?:абел|ВОК|олоконн).{0,140}", t, re.I))[:20]:
            s = m.group(0).strip()
            if s[:50] in seen:
                continue
            seen.add(s[:50])
            print("  …", s[:220])

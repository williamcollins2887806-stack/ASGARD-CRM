# -*- coding: utf-8 -*-
"""Финальная проверка: все URL в БД для 15 карточек существуют и не пустые."""
import io
import json
import sys
sys.path.insert(0, "tools")
from _pp_sql import run_sql, _connect  # noqa: E402

cards = [5043, 5044, 5218, 6050, 6052, 6053, 6054, 6055, 6056, 6057, 6058, 6059, 6060, 6061, 6062]
chunk = ",".join(map(str, cards))
o, _ = run_sql("SELECT coalesce(photo_url,''), "
               "coalesce(array_to_string(photos, E'\\n'),'') "
               f"FROM equipment WHERE id IN ({chunk});", "p")
urls = []
for l in o.splitlines():
    for x in l.replace("|", "\n").splitlines():
        x = x.strip()
        if x.startswith("/uploads/"):
            urls.append(x)
urls = sorted(set(urls))
print("уникальных URL в БД:", len(urls))

ssh = _connect()
try:
    cmd = "; ".join(f'printf "%s " "{u}"; stat -c %s "/var/www/asgard-crm{u}" 2>/dev/null || echo MISSING'
                    for u in urls)
    _, out, _ = ssh.exec_command(cmd, timeout=180)
    txt = out.read().decode("utf-8", "replace")
finally:
    ssh.close()

miss = zero = ok = 0
for line in txt.splitlines():
    line = line.strip()
    if not line:
        continue
    parts = line.rsplit(" ", 1)
    if len(parts) != 2:
        continue
    u, sz = parts
    if sz == "MISSING":
        miss += 1
        print("  MISSING:", u)
    elif not sz.isdigit() or int(sz) == 0:
        zero += 1
        print("  ПУСТОЙ:", u, sz)
    else:
        ok += 1

print(f"\nсуществуют и не пустые: {ok}")
print(f"отсутствуют: {miss}")
print(f"нулевого размера: {zero}")
print("\nИТОГ:", "ВСЁ НА МЕСТЕ" if miss == 0 and zero == 0 else "ЕСТЬ ПРОБЛЕМЫ")

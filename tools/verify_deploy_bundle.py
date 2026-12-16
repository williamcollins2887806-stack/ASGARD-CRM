#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Полнота бандла деплоя (30.11.2026, FAIL-2 верификатора).

── Дефект, который ловим ───────────────────────────────────────────────────
Фикс `mergePrefill` (снятие РП не затирается автозаполнением) был внесён в
`src/services/checklist-autofill.js`, но файла НЕ БЫЛО в `ASSETS` деплой-скрипта.
Тесты зелёные, код локально правильный, а на прод изменение не доехало бы —
класс «FIXED ≠ DEPLOYED», который проверяется только сравнением списков.

── Что проверяем ───────────────────────────────────────────────────────────
1. Каждый файл, изменённый коммитом (~HEAD), либо входит в бандл деплоя,
   либо явно объявлен как «не деплойный» (тесты, tools, ledger) — с причиной.
2. Каждый файл бандла существует на диске.
3. Каждый MARKER существует там, где объявлен (иначе гейт деплоя упадёт позже).

Запуск: python tools/verify_deploy_bundle.py
"""

import io
import os
import re
import subprocess
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "tools", "deploy_checklist_manual_20_28_872.py")

FAILED = 0
TOTAL = 0


def check(name, ok, detail=""):
    global FAILED, TOTAL
    TOTAL += 1
    if not ok:
        FAILED += 1
    print(("PASS " if ok else "FAIL ") + name + (("  — " + detail) if detail else ""))


src = io.open(SCRIPT, encoding="utf-8").read()


def grab_list(name):
    """Достаёт строки из Python-списка вида NAME = [ "a", "b" ]."""
    m = re.search(r"^%s\s*=\s*\[(.*?)\]" % name, src, re.M | re.S)
    if not m:
        return []
    return re.findall(r'"([^"]+)"', m.group(1))


ASSETS = grab_list("ASSETS")
SHELL = grab_list("SHELL")
# MARKERS — маркеры, которые ДОЛЖНЫ быть; ABSENT_MARKERS — которых быть НЕ должно.
m_abs = re.search(r"^ABSENT_MARKERS\s*=\s*\[(.*?)^\]", src, re.M | re.S)
absent_block = m_abs.group(1) if m_abs else ""
src_no_absent = src.replace(absent_block, "") if absent_block else src
MARKERS = re.findall(r'\("([^"]+)",\s*("(?:[^"\\]|\\.)*"|\'[^\']*\'),\s*"([^"]+)"\)', src_no_absent, re.S)
ABSENT = re.findall(r'\("([^"]+)",\s*"([^"]+)",\s*"([^"]+)"\)', absent_block, re.S)
TAR_FILES = grab_list("TAR_FILES")

print("=== Состав бандла ===")
print("  ASSETS: %d, SHELL: %d, TAR: %d" % (len(ASSETS), len(SHELL), len(TAR_FILES)))

check("TAR_FILES = ASSETS + SHELL", set(TAR_FILES) == set(ASSETS) | set(SHELL) or not TAR_FILES,
      "иначе часть файлов «забыта» при сборке tar")

# ── 1. Файлы, которых не хватает в бандле ────────────────────────────────────
# Всё, что изменилось в этом коммите и относится к продукту, обязано ехать.
# Явные исключения — с причиной. Пустая причина = «забыли», а не «не надо».
NON_DEPLOY = {
    # D-537 (чужая задача, другой батч) — не предмет этого деплоя.
    "public/assets/js/registry_tab.js": "D-537, чужой батч",
    "src/routes/pm-duty.js": "D-537, чужой батч (пересекается с чужим роутом)",
}

changed = subprocess.check_output(
    ["git", "diff", "--name-only", "806a7e0e..HEAD"], cwd=ROOT, text=True).split()

product_changed = [p for p in changed
                   if p.startswith(("src/", "public/assets/", "migrations/"))]

missing = [p for p in product_changed
           if p not in TAR_FILES and p not in ASSETS and p not in NON_DEPLOY]
check("каждый изменённый продуктовый файл есть в бандле или объяснён", not missing,
      "НЕ ДОЕДЕТ: " + ", ".join(missing) if missing else
      "changed=%d, объяснено=%d" % (len(product_changed), len(NON_DEPLOY)))

# ── 2. Файлы бандла существуют ───────────────────────────────────────────────
absent = [p for p in TAR_FILES if not os.path.isfile(os.path.join(ROOT, p))]
check("все файлы бандла существуют на диске", not absent, ", ".join(absent) if absent else "ок")

# ── 3. Маркеры существуют там, где объявлены ─────────────────────────────────
bad_markers = []
for rel, needle_lit, label in MARKERS:
    # needle_lit — питоновский литерал строки, снимаем кавычки и разэкранируем.
    try:
        needle = eval(needle_lit)  # noqa: S307 — литерал из нашего же файла
    except Exception:  # noqa: BLE001
        bad_markers.append((rel, label, "не разобрал литерал"))
        continue
    path = os.path.join(ROOT, rel)
    if not os.path.isfile(path):
        bad_markers.append((rel, label, "файла нет"))
        continue
    text = io.open(path, encoding="utf-8", errors="replace").read()
    if needle not in text:
        bad_markers.append((rel, label, "маркера нет"))

check("каждый MARKER есть в своём файле", not bad_markers,
      "; ".join("%s (%s): %s" % (r, l, w) for r, l, w in bad_markers) if bad_markers
      else "маркеров: %d" % len(MARKERS))

# ── 4. VER согласован с оболочкой бандла ─────────────────────────────────────
m = re.search(r'^VER\s*=\s*"([0-9.]+)"', src, re.M)
VER = m.group(1) if m else None
sw = io.open(os.path.join(ROOT, "public", "sw.js"), encoding="utf-8").read()
m2 = re.search(r"SHELL_VERSION = '([0-9.]+)'", sw)
tree_ver = m2.group(1) if m2 else None
check("VER бандла == SHELL_VERSION дерева", VER == tree_ver,
      "VER=%s, дерево=%s%s" % (VER, tree_ver,
                               "" if VER == tree_ver else " → скрипт остановится на LOCAL MARKERS"))

print("")
if FAILED:
    print("ИТОГ: FAIL — %d из %d проверок провалено" % (FAILED, TOTAL))
    sys.exit(1)
print("ИТОГ: OK — %d/%d проверок полноты бандла пройдено" % (TOTAL, TOTAL))

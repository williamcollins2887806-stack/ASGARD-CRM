#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Негативный контроль проверки версии в deploy-скрипте (30.11.2026).

── Что было не так (два дефекта одного класса D-151) ───────────────────────
1. Проверка «на проде ровно VER, не новее» читала `{REMOTE}/public/sw.js`
   ПОСЛЕ `tar xzf`, то есть сравнивала файл, который скрипт сам же и записал.
   Упасть она не могла никогда.
2. Сам негативный контроль был тавтологичным: 7 из 11 проверок гоняли
   inline-копию логики, не связанную с продакшн-кодом. Выключение или
   инверсия реальной проверки оставляли тест зелёным.

── Как сейчас ──────────────────────────────────────────────────────────────
Логика вынесена в реальную функцию `version_guard()` деплой-скрипта, и тест
импортирует ЭТОТ модуль. Если функцию сломать/выключить/инвертировать —
тест обязан покраснеть, и это проверяется мутациями ниже.

Запуск: python tools/test_deploy_version_guard.py
"""

import importlib.util
import io
import os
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


def load_module(path):
    spec = importlib.util.spec_from_file_location("deploy_under_test", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


mod = load_module(SCRIPT)
VER = mod.VER

print("=== РЕАЛЬНЫЙ скрипт: VER = %s ===" % VER)
check("version_guard есть в скрипте и вызывается из main()",
      callable(getattr(mod, "version_guard", None))
      and "version_guard(prod_before, VER)" in io.open(SCRIPT, encoding="utf-8").read(),
      "иначе тест проверял бы копию логики, а не код")


def verdict(prod, ver):
    """Возвращает 'ok' | 'warn' | ('exit', сообщение)."""
    try:
        return mod.version_guard(prod, ver)
    except SystemExit as e:
        return ("exit", str(e))


def bump(v, n=1):
    head, tail = v.rsplit(".", 1)
    return head + "." + str(int(tail) + n)


# ── 1. Главный сценарий верификатора: прод 871, батч 869 ─────────────────────
print("\n=== Сценарий верификатора: откат номера назад ===")
res = verdict("20.28.871", "20.28.869")
check("прод впереди (871 > 869) → выкатка запрещена",
      isinstance(res, tuple) and res[0] == "exit" and "впереди" in res[1],
      "вердикт=%s" % (res,))

# ── 2. Нормальный бамп ───────────────────────────────────────────────────────
check("прод позади (866 < 869) → можно",
      verdict("20.28.866", VER) == "ok")
check("прод равен (869) → можно, но с предупреждением",
      verdict(VER, VER) == "warn")

# ── 3. Fail-closed ───────────────────────────────────────────────────────────
res = verdict("", VER)
check("версия прода не прочитана → запрет (fail-closed)",
      isinstance(res, tuple) and res[0] == "exit" and "прочитать" in res[1],
      "вердикт=%s" % (res,))

# ── 4. Смена minor: сравнение ПОЛНОЕ, а не по последнему сегменту ────────────
# По истории public/sw.js таких переходов 17 из 766; наивное сравнение
# последнего сегмента даёт ложный «прод впереди».
check("20.26.92 (прод) vs 20.28.29 (наш) → можно (реальный рост, minor вырос)",
      verdict("20.26.92", "20.28.29") == "ok",
      "последний сегмент 92 > 29 — наивная проверка заблокировала бы выкатку")
check("20.28.5 vs 20.27.99 → запрещено (minor у прода БОЛЬШЕ)",
      isinstance(verdict("20.28.5", "20.27.99"), tuple),
      "21.0.5 vs 20.99.9 не должно проскочить")

# ── 5. Одиночные цифры версии не ломают разбор ──────────────────────────────
check("короткая версия (2 сегмента) не падает",
      verdict("20.28", "20.28.1") == "ok" or isinstance(verdict("20.28", "20.28.1"), tuple),
      "разбор не бросает ValueError")

# ── 6. Мутации: сломанная логика обязана изменить вердикт ────────────────────
print("\n=== Мутации реальной функции (гейт не тавтологичен) ===")
src = io.open(SCRIPT, encoding="utf-8").read()

mut_expectations = [
    # (описание, (что заменить, на что))
    ("выключить запрет отката",
     ('    if before > target:\n        raise SystemExit(', '    if False:\n        raise SystemExit(')),
    ("инвертировать сравнение",
     ('    if before > target:', '    if before < target:')),
    ("вернуть сравнение по последнему сегменту",
     ('    before, target = _ver_tuple(prod_before), _ver_tuple(ver)',
      '    before, target = _ver_tuple(prod_before)[-1:], _ver_tuple(ver)[-1:]')),
]

import tempfile

MATRIX = [
    ("20.28.871", "20.28.869"),   # прод впереди
    ("20.28.866", "20.28.869"),   # нормальный бамп
    ("20.28.869", "20.28.869"),   # равные
    ("", "20.28.869"),            # не прочитали
    ("20.26.92", "20.28.29"),     # смена minor (наивное сравнение ложно блокирует)
    ("20.28.5", "20.27.99"),      # minor у прода больше
]


def matrix(mod_):
    out = []
    for prod, ver in MATRIX:
        try:
            r = mod_.version_guard(prod, ver)
            out.append(r if isinstance(r, str) else str(r))
        except SystemExit as e:
            out.append("exit:" + str(e)[:40])
        except Exception as e:  # noqa: BLE001
            out.append("err:" + type(e).__name__)
    return out


base = matrix(mod)
tmpdir = tempfile.mkdtemp()
for i, (label, (old, new)) in enumerate(mut_expectations):
    if old not in src:
        check("мутация «%s» применима" % label, False, "маркер не найден — тест проверяет не тот код")
        continue
    mutated = src.replace(old, new, 1)
    path = os.path.join(tmpdir, "mutant_%d.py" % i)
    with io.open(path, "w", encoding="utf-8") as f:
        f.write(mutated)
    try:
        got = matrix(load_module(path))
    finally:
        os.unlink(path)
    # Поломка обязана проявиться хотя бы на одном входе из матрицы.
    diff_idx = [k for k in range(len(MATRIX)) if base[k] != got[k]]
    check("мутация «%s» ловится матрицей" % label, bool(diff_idx),
          "расхождений=%d%s" % (len(diff_idx),
                                (" (вход " + str(MATRIX[diff_idx[0]]) + ")") if diff_idx else ""))

# ── 7. Дисциплина гейта — по КОДУ скрипта ───────────────────────────────────
print("\n=== Дисциплина гейта в самом скрипте ===")
code_only = "\n".join(ln for ln in src.splitlines() if not ln.strip().startswith("#"))
check("в коде нет deploy_gate=False", "deploy_gate=False" not in code_only)
check("в коде есть deploy_gate=True", "deploy_gate=True" in code_only)
check("подпись .last-verified пишется ПОСЛЕ блока SSH",
      code_only.index("lv_file.write_text") > code_only.index('print("=== SSH ===")'))
check("версия прода читается ДО распаковки tar",
      code_only.index("prod_before") < code_only.index("tar xzf"))

print("")
if FAILED:
    print("ИТОГ: FAIL — %d из %d проверок провалено" % (FAILED, TOTAL))
    sys.exit(1)
print("ИТОГ: OK — %d/%d проверок пройдено" % (TOTAL, TOTAL))

"""Проверка: в перечисленных файлах изменились ТОЛЬКО номера версий."""
import re
import subprocess
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

FILES = sys.argv[1:]


def norm(t):
    t = re.sub(r"\?v=[\d.]+", "?v=VER", t)
    t = re.sub(r"(SHELL_VERSION\s*=\s*['\"])[\d.]+", r"\1VER", t)
    t = re.sub(r"(ASGARD_SHELL_VERSION\s*=\s*['\"])[\d.]+", r"\1VER", t)
    # h/index.html держит версию в локальной переменной
    t = re.sub(r"(var\s+VER\s*=\s*['\"])[\d.]+", r"\1VER", t)
    return t


bad = 0
for f in FILES:
    # git -p пути только с прямыми слэшами: с «\» git show возвращает пустоту
    gitpath = f.replace("\\", "/")
    try:
        old = subprocess.run(["git", "show", "HEAD:" + gitpath],
                             capture_output=True, text=True, encoding="utf-8").stdout
    except Exception as e:
        print(f"{f}: ошибка чтения HEAD — {e}")
        bad += 1
        continue
    if not old.strip():
        print(f"ПРОВАЛ {f}: git show вернул пусто (неверный путь?)")
        bad += 1
        continue
    new = open(f, encoding="utf-8").read()
    if norm(old) == norm(new):
        oldv = sorted(set(re.findall(r"\?v=([\d.]+)", old)))
        newv = sorted(set(re.findall(r"\?v=([\d.]+)", new)))
        print(f"OK   {f}: только версии {oldv} -> {newv}")
    else:
        bad += 1
        print(f"FAIL {f}: есть изменения помимо версий")
        o, n = norm(old).splitlines(), norm(new).splitlines()
        shown = 0
        for i, (a, b) in enumerate(zip(o, n)):
            if a != b and shown < 5:
                print(f"   строка {i+1}: - {a.strip()[:90]}")
                print(f"                + {b.strip()[:90]}")
                shown += 1

print()
print("ИТОГ:", "все файлы — только версии" if not bad else f"{bad} файлов с посторонними правками")
sys.exit(1 if bad else 0)

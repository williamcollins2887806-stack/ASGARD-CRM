"""Проверка: в public/index.html изменились ТОЛЬКО номера версий ?v="""
import re
import subprocess
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

old = subprocess.run(["git", "show", "HEAD:public/index.html"],
                     capture_output=True, text=True, encoding="utf-8").stdout
new = open("public/index.html", encoding="utf-8").read()

# Нормализуем все версии к одному плейсхолдеру: и ?v=, и ASGARD_SHELL_VERSION
def norm(t):
    t = re.sub(r"\?v=[\d.]+", "?v=VER", t)
    t = re.sub(r"(ASGARD_SHELL_VERSION\s*=\s*['\"])[\d.]+", r"\1VER", t)
    return t

if norm(old) == norm(new):
    print("OK: различия только в номерах ?v=")
    olds = set(re.findall(r"\?v=([\d.]+)", old))
    news = set(re.findall(r"\?v=([\d.]+)", new))
    print(f"  было версий: {sorted(olds)}")
    print(f"  стало версий: {sorted(news)}")
    print(f"  вхождений ?v=: было {len(re.findall(r'\?v=', old))}, "
          f"стало {len(re.findall(r'\?v=', new))}")
else:
    print("ВНИМАНИЕ: есть изменения помимо версий")
    # Покажем первые расхождения
    o, n = norm(old).splitlines(), norm(new).splitlines()
    shown = 0
    for i, (a, b) in enumerate(zip(o, n)):
        if a != b and shown < 10:
            print(f"  строка {i+1}:")
            print(f"    - {a.strip()[:120]}")
            print(f"    + {b.strip()[:120]}")
            shown += 1
    if len(o) != len(n):
        print(f"  строк было {len(o)}, стало {len(n)}")
    sys.exit(1)

"""Отладка: показать построчно, что не сошлось в sw.js после нормализации."""
import re
import subprocess
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

f = "public/sw.js"
old = subprocess.run(["git", "show", "HEAD:" + f],
                     capture_output=True, text=True, encoding="utf-8").stdout
new = open(f, encoding="utf-8").read()


def norm(t):
    t = re.sub(r"\?v=[\d.]+", "?v=VER", t)
    t = re.sub(r"(SHELL_VERSION\s*=\s*['\"])[\d.]+", r"\1VER", t)
    t = re.sub(r"(ASGARD_SHELL_VERSION\s*=\s*['\"])[\d.]+", r"\1VER", t)
    return t


o, n = norm(old), norm(new)
print("равны:", o == n, "| строк:", len(o.splitlines()), len(n.splitlines()))

ol, nl = o.splitlines(), n.splitlines()
diffs = 0
for i, (a, b) in enumerate(zip(ol, nl)):
    if a != b:
        diffs += 1
        if diffs <= 5:
            print(f"строка {i+1}:")
            print("  -", repr(a[:110]))
            print("  +", repr(b[:110]))
print("различающихся строк:", diffs)

# Что реально меняется в sw.js — покажем номера версий
print("\nверсии в старом:", sorted(set(re.findall(r"\d+\.\d+\.\d+", old)))[:6])
print("версии в новом :", sorted(set(re.findall(r"\d+\.\d+\.\d+", new)))[:6])

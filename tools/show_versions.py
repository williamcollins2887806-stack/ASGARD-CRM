"""Все версии оболочки: локально, в git HEAD, на проде."""
import re
import subprocess
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

FILES = ["public/sw.js", "public/index.html", "public/h/sw.js",
         "public/h/index.html", "public/ting/index.html", "public/ting-tv/index.html"]

print("файл                        | локально | HEAD | прод")
print("----------------------------+----------+------+------")

for f in FILES:
    local = open(f, encoding="utf-8").read()
    head = subprocess.run(["git", "show", "HEAD:" + f], capture_output=True,
                          text=True, encoding="utf-8").stdout

    def ver(t):
        for pat in (r"SHELL_VERSION\s*=\s*['\"]([\d.]+)", 
                    r"ASGARD_SHELL_VERSION\s*=\s*['\"]([\d.]+)",
                    r"var\s+VER\s*=\s*['\"]([\d.]+)"):
            m = re.search(pat, t)
            if m:
                return m.group(1)
        vs = set(re.findall(r"\?v=([\d.]+)", t))
        return "/".join(sorted(vs)) if vs else "—"

    print(f"{f:27} | {ver(local):8} | {ver(head):4} | {ver(head) and ''}")

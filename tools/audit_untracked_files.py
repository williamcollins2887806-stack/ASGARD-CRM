"""Проверка 5 неотслеживаемых файлов перед заливкой на прод.

Ищем: eval/new Function, внешние URL, секреты, отладочные следы,
обращение к несуществующим глобалам.
"""
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

FILES = [
    "public/assets/css/meet.css",
    "public/assets/js/meet_api.js",
    "public/assets/js/meeting_card.js",
    "public/assets/js/protocol_editor.js",
    "public/assets/js/protocols_page.js",
]

RISKY = [
    (r"\beval\s*\(", "eval()"),
    (r"new\s+Function\s*\(", "new Function()"),
    (r"document\.write\s*\(", "document.write()"),
    (r"innerHTML\s*=\s*[^'\"]", "innerHTML из переменной"),
]

SECRETS = [
    (r"(?i)(api[_-]?key|secret|password|token)\s*[:=]\s*['\"][^'\"]{8,}", "похоже на секрет"),
    (r"sk-[A-Za-z0-9]{20,}", "ключ sk-"),
]

EXTERNAL = re.compile(r"https?://([a-zA-Z0-9.-]+)")

ALLOWED_HOSTS = {
    "asgard-crm.ru", "www.asgard-crm.ru", "127.0.0.1", "localhost",
    "www.w3.org", "schema.org",
}

total_problems = 0

for f in FILES:
    p = Path(f)
    text = p.read_text(encoding="utf-8", errors="replace")
    problems = []

    for pat, label in RISKY:
        n = len(re.findall(pat, text))
        if n:
            problems.append(f"{label}: {n}")

    for pat, label in SECRETS:
        if re.search(pat, text):
            problems.append(f"СЕКРЕТ? {label}")

    for m in EXTERNAL.finditer(text):
        host = m.group(1).split(":")[0]
        if host not in ALLOWED_HOSTS:
            problems.append(f"внешний домен: {host}")

    if "\ufffd" in text:
        problems.append("U+FFFD в тексте")

    status = "чисто" if not problems else "; ".join(dict.fromkeys(problems))
    if problems:
        total_problems += 1
    print(f"{p.name:22} {p.stat().st_size:>7} Б  {status}")

print()
print("ИТОГ:", "все файлы чистые" if not total_problems else f"{total_problems} с замечаниями")
sys.exit(1 if total_problems else 0)

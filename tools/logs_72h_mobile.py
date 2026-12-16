#!/usr/bin/env python3
"""Второй проход: мобилка/field, 4xx по API-группам, контекст конкретных багов."""
import io
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

path = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/asgard_72h.log")
lines = path.read_text(encoding="utf-8", errors="replace").splitlines()

RID = re.compile(r'"reqId":"([^"]+)"')

req = {}
for line in lines:
    m = RID.search(line)
    if not m:
        continue
    rid = m.group(1)
    s = req.setdefault(rid, {})
    if '"req"' in line:
        um = re.search(r'"url":"([^"]*)"', line)
        mm = re.search(r'"method":"([^"]*)"', line)
        if um:
            s["url"] = um.group(1)
        if mm:
            s["method"] = mm.group(1)
    if '"res"' in line:
        sm = re.search(r'"statusCode":(\d+)', line)
        if sm:
            s["status"] = int(sm.group(1))

print("=== 1. API-группы: статусы (только /api, без сканеров) ===")
groups = Counter()
for rid, s in req.items():
    url = s.get("url", "")
    if not url.startswith("/api"):
        continue
    st = s.get("status", 0)
    if st < 400:
        continue
    if st == 404 and not re.match(r"^/api/(field|m|thing|mobile)", url):
        # 404 на /api/<неизвестный> — часто сканеры; отдельно считаем
        pass
    seg = "/".join(url.split("?")[0].split("/")[1:3])
    groups[(seg, st)] += 1
for (seg, st), n in groups.most_common(40):
    print(f"  n={n:4d}  {st}  {seg}")

print("\n=== 2. /api/field/* и /api/thing/* и /api/mobile* — все не-2xx с url ===")
field = Counter()
for rid, s in req.items():
    url = s.get("url", "")
    if not re.search(r"^/api/(field|thing|mobile|m/)", url):
        continue
    st = s.get("status", 0)
    if st and st >= 400:
        field[(st, s.get("method", "?"), url.split("?")[0])] += 1
for (st, meth, url), n in field.most_common(40):
    print(f"  n={n:4d}  {st} {meth} {url}")

print("\n=== 3. User-Agent: доля мобильных клиентов и их ошибки ===")
ua_all = Counter()
ua_err = Counter()
for line in lines:
    if "[client-error]" not in line:
        continue
    j = line.find("{")
    try:
        p = json.loads(line[j:])
    except Exception:
        continue
    ua = p.get("ua") or "?"
    if "Android" in ua or "iPhone" in ua or "Mobile" in ua:
        cls = "MOBILE"
    elif "YandexBot" in ua or "bot" in ua.lower():
        cls = "BOT"
    else:
        cls = "DESKTOP"
    ua_err[(cls, p.get("message"))] += 1
for (cls, msg), n in ua_err.most_common(20):
    print(f"  n={n:3d}  {cls}  {msg}")

print("\n=== 4. Запросы к мобильному бандлу (/m/) и field-страницам ===")
mob = Counter()
for rid, s in req.items():
    url = s.get("url", "")
    if url.startswith("/m") or "field" in url:
        st = s.get("status", 0)
        mob[(url.split("?")[0][:60], st)] += 1
for (url, st), n in mob.most_common(25):
    print(f"  n={n:4d}  {st}  {url}")

print("\n=== 5. [field-api] warn (полные строки) ===")
n = 0
for line in lines:
    if "[field-api]" in line:
        print("  ", line[:500])
        n += 1
        if n > 15:
            break

print("\n=== 6. Контекст office_not_confirmed (13.11 11:5x) ===")
idx = [i for i, l in enumerate(lines) if "office_not_confirmed" in l]
for i in idx[:2]:
    for j in range(max(0, i - 25), min(len(lines), i + 2)):
        L = lines[j]
        if "request completed" in L or "incoming request" in L or "outgoing" in L or "office" in L.lower():
            print("  ", L[:300])

print("\n=== 7. Все 400/403/409/410 с url (не сканеры) ===")
bad = Counter()
for rid, s in req.items():
    st = s.get("status", 0)
    url = s.get("url", "")
    if st in (400, 403, 409, 410):
        bad[(st, s.get("method", "?"), url.split("?")[0])] += 1
for (st, meth, url), n in bad.most_common(30):
    print(f"  n={n:4d}  {st} {meth} {url}")

print("\n=== 8. /api/tenders/registry/outcome-match-queue — кто и откуда ===")
for rid, s in req.items():
    if "outcome-match-queue" in s.get("url", ""):
        print("  ", rid, s)

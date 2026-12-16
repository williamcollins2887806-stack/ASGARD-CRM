#!/usr/bin/env python3
"""72-часовой разбор прод-лога asgard-crm: серверные ошибки, client-error (m/v2/vanilla), HTTP 4xx/5xx.

Запуск на проде: python3 /tmp/logs_72h_report.py /tmp/asgard_72h.log
Только чтение, ничего не пишет в систему кроме stdout.
"""
import io
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

TS_RE = re.compile(r"^(\w{3} \d{2} \d{2}:\d{2}:\d{2})")
RID_RE = re.compile(r'"reqId":"([^"]+)"')
LEVEL_RE = re.compile(r'"level":(\d+)\b')


def norm_msg(m):
    """Схлопываем переменные части, чтобы одинаковые ошибки не дробились."""
    s = m or "(no message)"
    s = re.sub(r'\b\d{2,}\b', '<N>', s)
    s = re.sub(r'\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b', '<uuid>', s)
    s = re.sub(r"'[^']{24,}'", "'<str>'", s)
    s = re.sub(r'"[A-Za-z0-9_\-]{24,}"', '"<str>"', s)
    s = re.sub(r'/[A-Za-z0-9_\-./]{12,}', '/<path>', s)
    return s[:220]


def main():
    path = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/asgard_72h.log")
    lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    print(f"# файл: {path}  строк: {len(lines)}")

    req = {}          # reqId -> {method,url,status,user,field,ip,time}
    err_msgs = Counter()
    err_samples = {}
    warn_msgs = Counter()
    client_err = []   # payloads
    req_err_lines = 0

    for line in lines:
        rid_m = RID_RE.search(line)
        rid = rid_m.group(1) if rid_m else None

        if rid:
            slot = req.setdefault(rid, {})
            if '"req"' in line and '"url"' in line:
                um = re.search(r'"url":"([^"]*)"', line)
                mm = re.search(r'"method":"([^"]*)"', line)
                if um:
                    slot["url"] = um.group(1)
                if mm:
                    slot["method"] = mm.group(1)
            if '"res"' in line:
                sm = re.search(r'"statusCode":(\d+)', line)
                if sm:
                    slot["status"] = int(sm.group(1))
            for key in ("user_id", "field_employee_id", "employee_id"):
                km = re.search(rf'"{key}":(\d+)', line)
                if km:
                    slot[key] = int(km.group(1))
            um = re.search(r'"user":\{[^}]*"id":(\d+)', line)
            if um:
                slot["user_id"] = int(um.group(1))
            im = re.search(r'"remoteAddress":"([^"]+)"', line) or re.search(r'"ip":"([^"]+)"', line)
            if im:
                slot["ip"] = im.group(1)

        lvl_m = LEVEL_RE.search(line)
        if lvl_m and int(lvl_m.group(1)) >= 50:
            req_err_lines += 1
            jstart = line.find("{")
            msg = None
            if jstart >= 0:
                try:
                    o = json.loads(line[jstart:])
                    msg = o.get("msg") or o.get("message") or (o.get("err") or {}).get("message")
                    if o.get("err") and isinstance(o["err"], dict):
                        msg = f"{msg or ''} | {o['err'].get('type', '')}: {o['err'].get('message', '')}"
                except Exception:
                    pass
            if not msg:
                em = re.search(r'"msg":"([^"]*)"', line) or re.search(r'"message":"([^"]*)"', line)
                msg = em.group(1) if em else line.split("]: ")[-1][:200]
            key = norm_msg(str(msg))
            err_msgs[key] += 1
            if key not in err_samples:
                err_samples[key] = (rid, line[:600])
        elif lvl_m and int(lvl_m.group(1)) == 40:
            em = re.search(r'"msg":"([^"]*)"', line)
            warn_msgs[norm_msg(em.group(1) if em else line[:160])] += 1
        else:
            # строки без pino-уровня: systemd, console.error
            if re.search(r"\b(fatal|uncaught|unhandled|OOM|Failed with result|status=9/KILL)", line, re.I):
                warn_msgs[norm_msg(line.split("]: ")[-1][:180])] += 1

        if "[client-error]" in line:
            jstart = line.find("{")
            payload = {}
            if jstart >= 0:
                try:
                    payload = json.loads(line[jstart:])
                except Exception:
                    payload = {}
            if not payload.get("message"):
                mm = re.search(r'"message":"([^"]*)"', line)
                if mm:
                    payload["message"] = mm.group(1)
            client_err.append(payload)

    print("\n## 1. pino level>=50 (серверные ошибки)")
    print(f"строк с ошибками: {req_err_lines}, уникальных видов: {len(err_msgs)}")
    for msg, n in err_msgs.most_common(60):
        print(f"  n={n:5d}  {msg}")
        smp = err_samples[msg]
        print(f"           sample_rid={smp[0]}")

    print("\n## 2. pino level=40 (warn) — топ")
    for msg, n in warn_msgs.most_common(30):
        print(f"  n={n:5d}  {msg}")

    print("\n## 3. HTTP по статусам")
    st = Counter()
    for rid, s in req.items():
        st[s.get("status", 0)] += 1
    for code, n in sorted(st.items()):
        print(f"  {code}: {n}")

    print("\n## 4. 5xx по маршрутам (с id/пользователями)")
    five = Counter()
    five_ctx = defaultdict(list)
    for rid, s in req.items():
        code = s.get("status", 0)
        if code >= 500:
            base = re.sub(r"/\d+", "/:id", s.get("url", "?").split("?", 1)[0])
            key = (code, s.get("method", "?"), base)
            five[key] += 1
            if len(five_ctx[key]) < 4:
                five_ctx[key].append((rid, s.get("user_id"), s.get("field_employee_id"), s.get("ip")))
    for key, n in five.most_common(40):
        print(f"  n={n:5d}  {key[0]} {key[1]} {key[2]}")
        for c in five_ctx[key]:
            print(f"           rid={c[0]} user={c[1]} field={c[2]} ip={c[3]}")

    print("\n## 5. 4xx по маршрутам (топ-30)")
    four = Counter()
    for rid, s in req.items():
        code = s.get("status", 0)
        if 400 <= code < 500:
            base = re.sub(r"/\d+", "/:id", s.get("url", "?").split("?", 1)[0])
            four[(code, base)] += 1
    for key, n in four.most_common(30):
        print(f"  n={n:5d}  {key[0]} {key[1]}")

    print("\n## 6. [client-error] — всего " + str(len(client_err)))
    by_src = Counter()
    by_src_kind = Counter()
    by_msg = Counter()
    by_msg_src = {}
    by_url = Counter()
    by_user = Counter()
    upload_issues = Counter()

    for p in client_err:
        src = p.get("source") or "unknown"
        kind = p.get("kind") or "?"
        msg = p.get("message") or p.get("error") or "(empty)"
        by_src[src] += 1
        by_src_kind[(src, kind)] += 1
        k = norm_msg(str(msg))
        by_msg[k] += 1
        by_msg_src.setdefault(k, Counter())[src] += 1
        url = (p.get("url") or "").split("?")[0]
        if url:
            by_url[(src, url[:120])] += 1
        uid = p.get("user_id")
        fe = p.get("field_employee_id")
        if uid:
            by_user[("user", uid, k[:70])] += 1
        if fe:
            by_user[("field", fe, k[:70])] += 1

    print("  по source:", dict(by_src))
    print("  по source+kind:")
    for (src, kind), n in by_src_kind.most_common(20):
        print(f"    n={n:5d}  {src}/{kind}")
    print("  топ сообщений:")
    for msg, n in by_msg.most_common(45):
        print(f"    n={n:5d}  {msg}")
        print(f"             источники: {dict(by_msg_src.get(msg, {}))}")
    print("  топ страниц:")
    for (src, url), n in by_url.most_common(25):
        print(f"    n={n:5d}  [{src}] {url}")
    print("  по пользователям (top 30):")
    for (kind, ident, msg), n in by_user.most_common(30):
        print(f"    n={n:4d}  {kind}={ident}  {msg}")


if __name__ == "__main__":
    main()

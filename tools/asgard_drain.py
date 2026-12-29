#!/usr/bin/env python3
"""
asgard_drain.py — дождаться завершения активных ходов Мимира перед деплоем.

Зачем (D-580, WP1-1.3): рестарт сервиса посреди L3-разбора рвал SSE и оставлял
прогоны/трассы в `running` (11 interrupted из 66). Теперь:
  - `/api/health` отдаёт `active_chat_runs` и `draining`;
  - при SIGTERM сервис выставляет `draining=true`, новые `/message` получают
    503 SERVICE_DRAINING, активные ходы ждут DRAIN_MS (по умолчанию 8 с).

Использование в deploy-скрипте ПЕРЕД `systemctl restart asgard-crm`:
    python3 tools/asgard_drain.py --base https://asgard-crm.ru --timeout 60
    # exit 0 — активных чатов нет (можно рестартовать)
    # exit 2 — не дождались за timeout (рестарт всё равно возможен: drain
    #          честно пометит прерванные прогоны interrupted)

Опции:
    --base URL        база (по умолчанию PUBLIC_APP_URL или https://asgard-crm.ru)
    --timeout SEC     сколько ждать (по умолчанию 60)
    --interval SEC    период опроса (по умолчанию 2)
    --allow-busy      не ждать, просто вывести статус (exit 0 всегда)
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request


def fetch_health(base: str, timeout: float = 8.0):
    url = base.rstrip("/") + "/api/health"
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "asgard-drain/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", "replace"))


def main() -> int:
    ap = argparse.ArgumentParser(description="Дождаться завершения активных чатов Мимира (drain).")
    ap.add_argument("--base", default=os.environ.get("PUBLIC_APP_URL", "https://asgard-crm.ru"))
    ap.add_argument("--timeout", type=float, default=60.0)
    ap.add_argument("--interval", type=float, default=2.0)
    ap.add_argument("--allow-busy", action="store_true")
    args = ap.parse_args()

    started = time.time()
    while True:
        try:
            h = fetch_health(args.base)
            active = int(h.get("active_chat_runs") or 0)
            draining = bool(h.get("draining"))
            print(f"[drain] active_chat_runs={active} draining={draining} status={h.get('status')}")
            if active <= 0 or args.allow_busy:
                print("[drain] OK — активных чатов нет, можно перезапускать")
                return 0
        except (urllib.error.URLError, urllib.error.HTTPError, ValueError, TimeoutError) as e:
            print(f"[drain] health недоступен: {e}")
        if time.time() - started >= args.timeout:
            print(f"[drain] TIMEOUT {args.timeout:.0f}s — активные чаты не завершились "
                  f"(рестарт честно пометит их interrupted)")
            if args.allow_busy:
                return 0
            return 2
        time.sleep(max(0.2, args.interval))


if __name__ == "__main__":
    sys.exit(main())

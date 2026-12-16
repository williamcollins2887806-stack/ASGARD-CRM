#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Ищет признаки категории объекта в документах 8 тендеров.

Категория определяет ставку смены (ground 5500 / ground_hard 6500 /
mlsp 8000 / warehouse 5000), поэтому её надо ставить по факту из ТЗ,
а не «на глаз». Скрипт вытаскивает ключевые фразы и считает попадания,
чтобы я мог поставить категорию с цитатой.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]

# Признаки по категориям. Порядок важен: МЛСП проверяем первым, потому что
# «платформа» перебивает «землю», если в тексте есть и то и другое.
PATTERNS = {
    "mlsp": [
        r"млсп", r"платформ", r"приразломн", r"морск\w* (?:объект|месторожден|платформ)",
        r"ледостойк", r"морск\w* ледостойк", r"iglav", r"шельф", r"акватори"
    ],
    "ground_hard": [
        r"газоопасн", r"взрывоопасн", r"работ\w* на высоте", r"высотн", r"шахт",
        r"колодц", r"замкнут\w* пространств", r"вредн\w* услов", r"арктик",
        r"ямало-ненецк", r"янао", r"зимов", r"нахождени\w* в резервуар",
        r"сосуд\w* под давлени", r"отглуш", r"сероводород"
    ],
    "ground": [
        r"открыт\w* площадк", r"территори\w* (?:заказчика|предприятия|объекта)",
        r"промплощадк", r"наземн", r"грэс", r"тэц", r"котельн", r"цех\w* заказчика"
    ],
    "warehouse": [
        r"склад\w* (?:нашего|подрядчика|асгард)", r"работ\w* на (?:своей|нашей) территори",
        r"на территории подрядчика", r"на складе подрядчика"
    ]
}

TEXT_SQL = r"""
SELECT t.id,
       coalesce(t.customer_name,'') || ' || ' || coalesce(t.tender_title,'') AS head,
       left(coalesce(string_agg(d.ocr_text, ' '), ''), 60000) AS body
  FROM tenders t
  LEFT JOIN documents d ON d.tender_id = t.id AND d.ocr_text IS NOT NULL
 WHERE t.id IN ({ids})
 GROUP BY t.id, t.customer_name, t.tender_title
"""


def main() -> int:
    key = None
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            key = loader.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy"))
            break
        except Exception:
            continue
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect("92.242.61.184", username="root", pkey=key, timeout=25, banner_timeout=25, auth_timeout=25)

    sql = (
        "SELECT coalesce(json_agg(json_build_object("
        "'id', id, 'head', coalesce(customer_name,'') || ' || ' || coalesce(tender_title,''), "
        "'body', left(coalesce(body,''), 60000))), '[]'::json)::text FROM ("
        "SELECT t.id, t.customer_name, t.tender_title, "
        "string_agg(d.ocr_text, ' ') AS body "
        "FROM tenders t LEFT JOIN documents d ON d.tender_id = t.id AND d.ocr_text IS NOT NULL "
        f"WHERE t.id IN ({','.join(str(i) for i in IDS)}) "
        "GROUP BY t.id, t.customer_name, t.tender_title"
        ") s"
    )
    remote = "/tmp/cat_probe.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}",
        timeout=240,
    )
    data = out.read().decode("utf-8", "replace").strip()
    e = err.read().decode("utf-8", "replace")
    if e.strip():
        print("STDERR:", e[:300])

    try:
        rows = json.loads(data) if data else []
    except Exception as ex:
        print("не разобрал:", str(ex)[:200], data[:200])
        rows = []

    result = {}
    for row in rows:
        tid = row.get("id")
        head = row.get("head") or ""
        body = row.get("body") or ""
        blob = (head + " " + body).lower()
        scores = {}
        quotes = {}
        for cat, pats in PATTERNS.items():
            hits = 0
            q = []
            for pat in pats:
                m = re.search(pat, blob)
                if m:
                    hits += 1
                    start = max(0, m.start() - 45)
                    q.append(blob[start:m.end() + 45].replace("\n", " ").strip())
            scores[cat] = hits
            quotes[cat] = q[:2]
        best = max(scores, key=lambda k: scores[k]) if any(scores.values()) else None
        result[tid] = {"scores": scores, "best": best,
                       "quotes": {k: v for k, v in quotes.items() if v},
                       "head": head[:90], "body_len": len(body)}

    for tid, r in result.items():
        print(f"  {tid}: best={r['best']} scores={r['scores']} body={r['body_len']}")
        print(f"        {r['head']}")
        for cat, qs in r["quotes"].items():
            print(f"        [{cat}] {qs[0][:110]}")

    out_path = Path(__file__).resolve().parents[1] / "tmp" / "site-category-probe.json"
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\n→", out_path)
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

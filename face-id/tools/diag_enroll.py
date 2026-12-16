#!/usr/bin/env python3
"""Диагностика enroll: почему кадр получил 422. Печатает причины отказа сервера."""

from __future__ import annotations

import io
import json
import sys
import uuid
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:3301"


def multipart(fields: dict, files: list[tuple[str, str, bytes]]):
    boundary = "----diag" + uuid.uuid4().hex
    out = io.BytesIO()
    for k, v in fields.items():
        out.write(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    for name, filename, blob in files:
        out.write(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; '
            f'filename="{filename}"\r\nContent-Type: image/jpeg\r\n\r\n'.encode()
        )
        out.write(blob + b"\r\n")
    out.write(f"--{boundary}--\r\n".encode())
    return out.getvalue(), {"Content-Type": f"multipart/form-data; boundary={boundary}"}


def main() -> int:
    path = Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT / "tests" / "fixtures" / "einstein.jpg"
    blob = path.read_bytes()

    # текущие гейты
    with urllib.request.urlopen(BASE + "/admin/thresholds", timeout=10) as r:
        gates = json.loads(r.read())["quality_gates"]
    print("текущие гейты:", gates)

    body, hdrs = multipart(
        {"full_name": "Диагностика Кадра", "consent": "true"},
        [("photos", path.name, blob)],
    )
    req = urllib.request.Request(BASE + "/employees", data=body, headers=hdrs, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            data = json.loads(r.read())
        print(f"201 OK: добавлено эталонов {data.get('added_embeddings')}")
        emp_id = data.get("id")
        if emp_id:
            d = urllib.request.Request(BASE + f"/employees/{emp_id}", method="DELETE")
            urllib.request.urlopen(d, timeout=10)
            print("тестовый сотрудник удалён")
        return 0
    except urllib.error.HTTPError as e:
        payload = json.loads(e.read())
        print(f"{e.code}:")
        print(json.dumps(payload, ensure_ascii=False, indent=2)[:1200])
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

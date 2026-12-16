#!/usr/bin/env python3
"""Диагностика 1:N на стенде: один кадр, печать кандидатов и матрицы сходства."""

from __future__ import annotations

import base64
import json
import ssl
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

BASE = sys.argv[1] if len(sys.argv) > 1 else "https://asgard-crm.ru/face/api/v1"
USER = "asgard"
PASS = "AsgardFace2026"


def main() -> int:
    from tools.e2e_check import crop_face, need_images

    a, b = need_images()
    face_a = crop_face(a, 0)
    face_b = crop_face(b, 0)

    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    token = base64.b64encode(f"{USER}:{PASS}".encode()).decode()
    hdrs = {"Authorization": "Basic " + token}

    boundary = "----facebench" + "0" * 12

    def post(path: str, blob: bytes) -> dict:
        body = (
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"photo\"; filename=\"f.jpg\"\r\n"
            "Content-Type: image/jpeg\r\n\r\n"
        ).encode() + blob + b"\r\n" + f"--{boundary}--\r\n".encode()
        r = urllib.request.Request(
            BASE + path, data=body,
            headers={**hdrs, "Content-Type": f"multipart/form-data; boundary={boundary}"},
            method="POST",
        )
        return json.loads(urllib.request.urlopen(r, timeout=90, context=ctx).read())

    def get(path: str) -> dict:
        r = urllib.request.Request(BASE + path, headers=hdrs)
        return json.loads(urllib.request.urlopen(r, timeout=30, context=ctx).read())

    emps = get("/employees")["employees"]
    print("сотрудники:")
    for e in emps:
        print(f"  {e['id'][:8]} {e['full_name']:20s} эталонов={e['embeddings']} model={e['model_id']}")

    for label, blob in (("A", face_a), ("B", face_b)):
        res = post("/identify", blob)
        print(f"\n1:N кадр {label}: decision={res.get('decision')} top1={res.get('top1')} "
              f"top2={res.get('top2')} margin={res.get('margin')}")
        for i, c in enumerate(res.get("candidates") or []):
            print(f"   #{i+1} {c['employee_id'][:8]} {c.get('name')} score={c['score']}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

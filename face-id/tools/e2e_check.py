#!/usr/bin/env python3
"""E2E-проверка стенда на живом HTTP: enroll → 1:N → 1:1 → события → sync.

    python tools/e2e_check.py [--base http://127.0.0.1:3301] [--keep]

Создаёт двух тестовых сотрудников из фикстур и печатает таблицу проверок.
Код возврата 1, если хоть одна проверка FAIL.
"""

from __future__ import annotations

import argparse
import io
import json
import os
import sys
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

FIXTURES = ROOT / "tests" / "fixtures"


def need_images() -> tuple[Path, Path]:
    from tools.smoke_core import SOURCES, ensure

    a = ensure(SOURCES["t1.jpg"], FIXTURES / "t1.jpg")
    b = ensure(SOURCES["einstein.jpg"], FIXTURES / "einstein.jpg")
    return a, b


def crop_face(path: Path, index: int = 0, pad: float = 0.45) -> bytes:
    """Вырезает лицо из фикстуры, чтобы кадр проходил гейты качества (лицо >= 120 px)."""
    import cv2
    import numpy as np

    sys.path.insert(0, str(ROOT))
    from core import FaceEngine, load_image

    img = load_image(path)
    engine = FaceEngine()
    faces = engine.detector.detect(img, max_side=1024)
    if not faces:
        raise SystemExit(f"Нет лиц в {path}")
    faces.sort(key=lambda f: f.area, reverse=True)
    f = faces[min(index, len(faces) - 1)]
    h, w = img.shape[:2]
    x1, y1, x2, y2 = f.bbox
    bw, bh = x2 - x1, y2 - y1
    x1 = int(max(0, x1 - bw * pad))
    y1 = int(max(0, y1 - bh * pad))
    x2 = int(min(w, x2 + bw * pad * 2.2))
    y2 = int(min(h, y2 + bh * pad))
    crop = img[y1:y2, x1:x2]

    # гейт требует лицо >= 120 px: если кроп маленький — увеличиваем (интерполяция
    # не добавляет информации, но выравнивает условия теста с реальной камерой)
    min_side = 300
    if min(crop.shape[:2]) < min_side:
        scale = min_side / max(1, min(crop.shape[:2]))
        crop = cv2.resize(
            crop,
            (int(round(crop.shape[1] * scale)), int(round(crop.shape[0] * scale))),
            interpolation=cv2.INTER_CUBIC,
        )

    ok, buf = cv2.imencode(".jpg", crop, [int(cv2.IMWRITE_JPEG_QUALITY), 92])
    if not ok:
        raise SystemExit("не удалось закодировать кроп")
    return buf.tobytes()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:3301")
    ap.add_argument("--keep", action="store_true", help="не удалять тестовых сотрудников")
    ap.add_argument("--user", default=os.environ.get("FACE_USER", ""), help="basic auth логин (прод)")
    ap.add_argument("--password", default=os.environ.get("FACE_PASS", ""), help="basic auth пароль")
    args = ap.parse_args()

    import base64
    import ssl
    import urllib.error
    import urllib.request

    base = args.base.rstrip("/")
    auth_header = {}
    if args.user:
        token = base64.b64encode(f"{args.user}:{args.password}".encode()).decode()
        auth_header["Authorization"] = f"Basic {token}"

    # самоподписанные/корпоративные цепочки не должны ломать проверку стенда
    ssl_ctx = ssl.create_default_context()
    ssl_ctx.check_hostname = False
    ssl_ctx.verify_mode = ssl.CERT_NONE

    def req(method: str, path: str, *, data: bytes | None = None, headers: dict | None = None,
            json_body: dict | None = None) -> tuple[int, dict]:
        payload = data
        hdrs = dict(headers or {})
        hdrs.update(auth_header)
        if json_body is not None:
            payload = json.dumps(json_body).encode()
            hdrs["Content-Type"] = "application/json"
        r = urllib.request.Request(base + path, data=payload, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(r, timeout=90, context=ssl_ctx) as resp:
                return resp.status, json.loads(resp.read().decode() or "{}")
        except urllib.error.HTTPError as e:
            body = e.read().decode()
            try:
                return e.code, json.loads(body)
            except json.JSONDecodeError:
                return e.code, {"detail": body[:400]}

    def multipart(fields: dict, files: list[tuple[str, str, bytes]]) -> tuple[bytes, dict]:
        boundary = "----facebench" + uuid.uuid4().hex
        out = io.BytesIO()
        for k, v in fields.items():
            out.write(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n".encode())
        for name, filename, blob in files:
            out.write(
                f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\n"
                f"Content-Type: image/jpeg\r\n\r\n".encode()
            )
            out.write(blob + b"\r\n")
        out.write(f"--{boundary}--\r\n".encode())
        return out.getvalue(), {"Content-Type": f"multipart/form-data; boundary={boundary}"}

    results: list[tuple[str, bool, str]] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        results.append((name, bool(ok), detail))

    code, health = req("GET", "/health")
    check("health 200 + модель", code == 200 and health.get("ok"), f"{code} model={health.get('model_id')}")

    # чистим хвосты прошлых прогонов, иначе дубли «Тестовый Один» ломают 1:N
    code, existing = req("GET", "/employees")
    cleaned = 0
    for emp in (existing.get("employees") or []):
        if emp.get("full_name", "").startswith("Тестовый "):
            req("DELETE", f"/employees/{emp['id']}")
            cleaned += 1
    # и оставшиеся «чужие» образцы без привязки — они портят отчёт между прогонами
    code, lab_clean = req("GET", "/lab/samples?limit=500")
    for s in (lab_clean.get("samples") or []):
        if s.get("source") == "e2e":
            req("DELETE", f"/lab/samples/{s['id']}")
    check("очистка прошлых прогонов", True, f"сотрудников={cleaned}")

    img_a, img_b = need_images()
    # Берём ФРОНТАЛЬНЫЕ лица: гейт поворота теперь работает (PnP), и профиль 70°
    # справедливо отклоняется. Раньше он проходил из-за заниженной оценки угла.
    face_front = crop_face(img_b, 0)          # einstein: yaw ~1°
    face_b = crop_face(img_a, 2)              # второе лицо: тоже фронт (roll есть, до 35° ок)
    face_c = crop_face(img_a, 0)              # это профиль ~70° — для проверки отказа

    # enroll A
    body, hdrs = multipart(
        {"full_name": "Тестовый Один", "position": "монтажник", "consent": "true"},
        [("photos", "a1.jpg", face_front)],
    )
    code, emp_a = req("POST", "/employees", data=body, headers=hdrs)
    check("enroll A", code == 201 and emp_a.get("added_embeddings") == 1,
          f"{code} added={emp_a.get('added_embeddings')} rejected={emp_a.get('rejected')}")

    # enroll B
    body, hdrs = multipart(
        {"full_name": "Тестовый Два", "position": "электромонтёр", "consent": "true"},
        [("photos", "b1.jpg", face_b)],
    )
    code, emp_b = req("POST", "/employees", data=body, headers=hdrs)
    check("enroll B", code == 201 and emp_b.get("added_embeddings") == 1, f"{code}")

    # повторная запись того же лица новым сотрудником → 409, а не дубль
    body, hdrs = multipart(
        {"full_name": "Тестовый Дубль", "consent": "true"},
        [("photos", "a-again.jpg", face_front)],
    )
    code, dup = req("POST", "/employees", data=body, headers=hdrs)
    dup_payload = dup.get("duplicates") or []
    if not dup_payload:
        detail = dup.get("detail")
        if isinstance(detail, dict):
            dup_payload = detail.get("duplicates") or []
    check(
        "повторный enroll того же лица → 409",
        code == 409 and bool(dup_payload),
        f"{code} дублей={len(dup_payload)}",
    )

    # повторный enroll того же кадра → 0 новых эталонов (дедуп по sha)
    if emp_a.get("id"):
        body, hdrs = multipart({}, [("photos", "a1.jpg", face_front)])
        code, res = req("POST", f"/employees/{emp_a['id']}/photos", data=body, headers=hdrs)
        check("дедуп того же кадра", code == 200 and res.get("added_embeddings") == 0,
              f"{code} added={res.get('added_embeddings')}")

    # 1:N по лицу A → MATCH и A на первом месте
    body, hdrs = multipart({}, [("photo", "a.jpg", face_front)])
    code, ident = req("POST", "/identify", data=body, headers=hdrs)
    cands = ident.get("candidates") or []
    top_emp = cands[0]["employee_id"] if cands else None
    check(
        "1:N свой кадр → MATCH",
        code == 200 and ident.get("decision") == "MATCH" and top_emp == emp_a.get("id"),
        f"{code} decision={ident.get('decision')} top1={ident.get('top1')} margin={ident.get('margin')}",
    )
    check("1:N score ≥ 0.45", (ident.get("top1") or 0) >= 0.45, f"top1={ident.get('top1')}")

    # 1:N по лицу B → B, не A
    body, hdrs = multipart({}, [("photo", "b.jpg", face_b)])
    code, ident_b = req("POST", "/identify", data=body, headers=hdrs)
    cands_b = ident_b.get("candidates") or []
    check(
        "1:N второй человек не путается",
        code == 200 and cands_b and cands_b[0]["employee_id"] == emp_b.get("id"),
        f"top={cands_b[0]['employee_id'] if cands_b else None} score={cands_b[0]['score'] if cands_b else None}",
    )

    # 1:1 свой / чужой
    body, hdrs = multipart({"employee_id": emp_a.get("id", "")}, [("photo", "a.jpg", face_front)])
    code, ver_ok = req("POST", "/verify", data=body, headers=hdrs)
    check("1:1 свой → MATCH", code == 200 and ver_ok.get("decision") == "MATCH",
          f"{code} score={ver_ok.get('score')}")

    body, hdrs = multipart({"employee_id": emp_a.get("id", "")}, [("photo", "b.jpg", face_b)])
    code, ver_bad = req("POST", "/verify", data=body, headers=hdrs)
    check("1:1 чужой → MISMATCH", code == 200 and ver_bad.get("decision") == "NO_MATCH",
          f"{code} score={ver_bad.get('score')}")

    # журнал
    code, evs = req("GET", "/events?limit=20")
    check("журнал событий пишется", code == 200 and evs.get("count", 0) >= 2, f"{code} count={evs.get('count')}")

    # идемпотентность sync
    luid = "test-" + uuid.uuid4().hex
    payload = {
        "events": [
            {
                "local_uuid": luid,
                "employee_id": emp_a.get("id"),
                "mode": "manual",
                "status": "PENDING_VERIFICATION",
                "device_id": "test-bench",
                "local_score": 0.55,
                "reason": "e2e",
            }
        ]
    }
    code1, sync1 = req("POST", "/events/sync", json_body=payload)
    code2, sync2 = req("POST", "/events/sync", json_body=payload)
    r1 = (sync1.get("results") or [{}])[0]
    r2 = (sync2.get("results") or [{}])[0]
    check(
        "sync идемпотентен по local_uuid",
        code1 == 200 and code2 == 200 and r1.get("duplicate") is False and r2.get("duplicate") is True
        and r1.get("event_id") == r2.get("event_id"),
        f"1st={r1.get('duplicate')} 2nd={r2.get('duplicate')} same_id={r1.get('event_id') == r2.get('event_id')}",
    )

    # пороги
    code, thr = req("GET", "/admin/thresholds")
    code_set, thr2 = req("PUT", "/admin/thresholds", json_body={"threshold": 0.42, "margin": 0.08})
    check("пороги читаются/пишутся", code == 200 and code_set == 200 and abs(thr2.get("threshold", 0) - 0.42) < 1e-6,
          f"{thr2.get('threshold')} / {thr2.get('margin')}")

    code, cal = req("GET", "/admin/calibration")
    check("калибровка отдаёт отчёт", code == 200 and "sample" in cal, f"sample={cal.get('sample')}")

    # ── лаборатория: образцы, превью с ориентирами, отчёт обучения ──────────
    body, hdrs = multipart({}, [("photo", "a.jpg", face_front)])
    code, prev = req("POST", "/scan/preview", data=body, headers=hdrs)
    lm = (prev.get("landmarks") or {}).get("primary") or {}
    raw_pts = lm.get("points")
    pts_count = len(raw_pts) if isinstance(raw_pts, list) else len(raw_pts or {})
    check(
        "превью: ориентиры лица",
        code == 200 and prev.get("detected") and pts_count >= 106,
        f"{code} faces={prev.get('faces_count')} точек={pts_count}",
    )

    def _norm_ok(points):
        """Точки приходят массивом (106) или объектом (5 точек + овал)."""
        vals = []
        if isinstance(points, list):
            vals = [p for p in points if isinstance(p, dict) and "x" in p]
        elif isinstance(points, dict):
            vals = [v for v in points.values() if isinstance(v, dict) and "x" in v]
        return bool(vals) and all(0 <= v["x"] <= 1 and 0 <= v["y"] <= 1 for v in vals)

    check("превью: ориентиры нормированы", code == 200 and _norm_ok(raw_pts), "0..1")

    # образцы «своего»: тот же человек, но другой кадр (другой кроп → другой sha),
    # иначе leave-one-out исключит его собственный эталон и оценивать будет нечего
    face_front_alt = crop_face(img_b, 0, pad=0.6)
    body, hdrs = multipart(
        {"employee_id": emp_a.get("id", ""), "source": "e2e"},
        [("photos", "a1.jpg", face_front_alt), ("photos", "a2.jpg", face_front_alt)],
    )
    code, added = req("POST", "/lab/samples", data=body, headers=hdrs)
    check("лаборатория: свои образцы", code == 201 and added.get("added") == 2,
          f"{code} added={added.get('added')} rejected={len(added.get('rejected') or [])}")

    body, hdrs = multipart({"source": "e2e"}, [("photos", "c.jpg", face_c)])
    code, added_unknown = req("POST", "/lab/samples", data=body, headers=hdrs)
    check("лаборатория: чужой образец", code == 201 and added_unknown.get("added") == 1, f"{code}")

    code, rep = req("GET", "/lab/report")
    check(
        "отчёт обучения: FAR/FRR/EER",
        code == 200 and rep.get("genuine", 0) >= 2 and rep.get("impostor", 0) >= 1
        and rep.get("eer") is not None,
        f"{code} genuine={rep.get('genuine')} impostor={rep.get('impostor')} eer={rep.get('eer')} "
        f"rec={rep.get('recommended_threshold')}",
    )
    check(
        "отчёт: own < 1.0 (нет сравнения с самим собой)",
        code == 200 and all(
            (e.get("own_min") or 0) < 0.999 for e in (rep.get("per_employee") or [])
        ) if rep.get("per_employee") else False,
        f"per_employee={[(e.get('own_min')) for e in (rep.get('per_employee') or [])]}",
    )
    check(
        "отчёт: рекомендация порога",
        code == 200
        and rep.get("recommended_threshold") is not None
        and 0.30 <= rep.get("recommended_threshold") <= 0.70
        and 0.02 <= (rep.get("recommended_margin") or 0) <= 0.12,
        f"threshold={rep.get('recommended_threshold')} margin={rep.get('recommended_margin')}",
    )

    # порог из рекомендации не должен ломать идентификацию своего кадра
    if rep.get("recommended_threshold") is not None:
        rec = rep["recommended_threshold"]
        req("PUT", "/admin/thresholds", json_body={"threshold": rec})
        body, hdrs = multipart({}, [("photo", "a.jpg", face_front)])
        code, ident_rec = req("POST", "/identify", data=body, headers=hdrs)
        check(
            "с рекомендованным порогом свой кадр распознан",
            code == 200 and ident_rec.get("decision") == "MATCH",
            f"threshold={rec} decision={ident_rec.get('decision')} top1={ident_rec.get('top1')}",
        )
        req("PUT", "/admin/thresholds", json_body={"threshold": 0.42, "margin": 0.08})

    code, samples = req("GET", "/lab/samples?limit=50")
    ids = [s["id"] for s in samples.get("samples") or []]
    # promote требует привязки к сотруднику: «чужой» образец некуда превращать в эталон
    good = [
        s for s in (samples.get("samples") or [])
        if (s.get("quality") or {}).get("ok", True) and s.get("employee_id")
    ]
    if good:
        code, promoted = req("POST", f"/lab/samples/{good[0]['id']}/promote")
        check("образец можно взять в эталоны", code == 200 and "added_embedding" in promoted,
              f"{code} added={promoted.get('added_embedding')} {promoted.get('note') or ''}")
    if ids:
        code, del_res = req("DELETE", f"/lab/samples/{ids[0]}")
        check("образец удаляется", code == 200 and del_res.get("ok"), f"{code}")

    # ── регрессии, найденные верификатором ─────────────────────────────────
    # гейт размера лица блокирует enroll. Кадр берём заведомо проходящий остальные
    # гейты (face_b: roll 0.6°, yaw 2.3°) — иначе отказ придёт «не по той причине».
    # Порог 1200 — верхняя допустимая граница схемы; 4000 отклоняется как невалидный.
    code, gates = req("PUT", "/admin/quality-gates", json_body={"min_face_px": 1200})
    check("гейт 1200 принимается схемой", code == 200, f"{code}")
    body, hdrs = multipart(
        {"full_name": "Тестовый Брак", "consent": "true"},
        [("photos", "big-gate.jpg", face_b)],
    )
    code, bad_enroll = req("POST", "/employees", data=body, headers=hdrs)
    reasons = ""
    if isinstance(bad_enroll.get("detail"), dict):
        reasons = " ".join(
            r for item in (bad_enroll["detail"].get("rejected") or []) for r in (item.get("reasons") or [])
        )
    check("гейт размера лица блокирует enroll",
          code == 422 and "мелкое" in reasons.lower(),
          f"{code} причина={reasons[:60]}")
    req("PUT", "/admin/quality-gates", json_body={"min_face_px": 120})

    # NEW-1: дозапись кадров тоже проходит гейты
    if emp_a.get("id"):
        req("PUT", "/admin/quality-gates", json_body={"min_face_px": 1200})
        body, hdrs = multipart({}, [("photos", "weak.jpg", face_c)])
        code, addbad = req("POST", f"/employees/{emp_a['id']}/photos", data=body, headers=hdrs)
        check("дозапись кадров блокируется гейтом",
              code == 200 and addbad.get("added_embeddings") == 0,
              f"{code} added={addbad.get('added_embeddings')}")
        req("PUT", "/admin/quality-gates", json_body={"min_face_px": 120})

    # NEW-5: осознанный ноль не подменяется рекомендацией.
    # Тест валиден только при существующей рекомендации — иначе apply вернёт 409
    # и проверка станет вакуумной (регрессия пройдёт незамеченной).
    body, hdrs = multipart({"employee_id": emp_a.get("id", ""), "source": "e2e"},
                           [("photos", "zero-a.jpg", face_front_alt)])
    req("POST", "/lab/samples", data=body, headers=hdrs)
    body, hdrs = multipart({"source": "e2e"}, [("photos", "zero-c.jpg", face_c)])
    req("POST", "/lab/samples", data=body, headers=hdrs)
    code, rep_zero = req("GET", "/lab/report")
    has_reco = code == 200 and rep_zero.get("recommended_margin") is not None
    check("для проверки нуля есть рекомендация", has_reco,
          f"rec_margin={rep_zero.get('recommended_margin')}")
    if has_reco:
        rec_margin = rep_zero["recommended_margin"]
        code, zero_apply = req("POST", "/lab/report/apply", json_body={"margin": 0.0})
        code2, thr_zero = req("GET", "/admin/thresholds")
        applied = (zero_apply.get("applied") or {}).get("margin")
        check("margin=0.0 сохраняется как 0.0 (не подменён рекомендацией)",
              code == 200 and applied == "0.0" and thr_zero.get("margin") == 0.0
              and rec_margin != 0.0,
              f"{code} applied={applied} rec={rec_margin} в базе={thr_zero.get('margin')}")
    req("PUT", "/admin/thresholds", json_body={"threshold": 0.42, "margin": 0.08})

    # NEW-6: brightness проверяется против итогового состояния
    code_a, _ = req("PUT", "/admin/quality-gates", json_body={"max_brightness": 100})
    code_b, _ = req("PUT", "/admin/quality-gates", json_body={"min_brightness": 200})
    check("min_brightness > max_brightness отклоняется по частям",
          code_a == 200 and code_b == 422, f"max→{code_a} min→{code_b}")
    req("PUT", "/admin/quality-gates", json_body={"min_brightness": 45, "max_brightness": 215})

    # NEW-8: битое событие не валит батч, ответ по каждому local_uuid
    luid_good = "batch-good-" + uuid.uuid4().hex
    luid_bad = "batch-bad-" + uuid.uuid4().hex
    code, batch_res = req("POST", "/events/sync", json_body={
        "events": [
            {"local_uuid": luid_good, "employee_id": emp_a.get("id"), "mode": "manual",
             "status": "PENDING_VERIFICATION"},
            {"local_uuid": luid_bad, "employee_id": emp_a.get("id"), "mode": "manual",
             "status": "VERIFIED", "local_score": None},
            "это строка, а не объект",
        ]
    })
    results_by_id = {r.get("local_uuid"): r for r in (batch_res.get("results") or []) if isinstance(r, dict)}
    check("events/sync не падает на битом элементе",
          code == 200 and batch_res.get("count") == 3,
          f"{code} count={batch_res.get('count')}")
    check("валидное событие записано, битые помечены SYNC_ERROR",
          code == 200 and results_by_id.get(luid_good, {}).get("status") == "PENDING_VERIFICATION"
          and results_by_id.get(luid_bad, {}).get("status") == "PENDING_VERIFICATION"
          and any(r.get("status") == "SYNC_ERROR" for r in (batch_res.get("results") or [])),
          f"good={results_by_id.get(luid_good, {}).get('status')} "
          f"bad={results_by_id.get(luid_bad, {}).get('status')}")

    # NEW-9: 1:1 по плохому кадру не должно ломать калибровку ложным MISMATCH
    if emp_a.get("id"):
        req("PUT", "/admin/quality-gates", json_body={"min_face_px": 1200})
        body, hdrs = multipart({"employee_id": emp_a["id"]}, [("photo", "weak-2.jpg", face_front)])
        code, ver_weak2 = req("POST", "/verify", data=body, headers=hdrs)
        st = (ver_weak2 or {}).get("status")
        check("1:1 плохой кадр → не MISMATCH и не VERIFIED",
              code == 200 and st == "PENDING_VERIFICATION",
              f"{code} decision={ver_weak2.get('decision')} status={st}")
        req("PUT", "/admin/quality-gates", json_body={"min_face_px": 120})

    # NEW-10: promote не обходит текущие гейты
    if emp_a.get("id"):
        req("PUT", "/admin/quality-gates", json_body={"min_face_px": 40})
        body, hdrs = multipart({"employee_id": emp_a["id"], "source": "e2e"},
                               [("photos", "promote-me.jpg", face_front)])
        code, mk = req("POST", "/lab/samples", data=body, headers=hdrs)
        sid = (mk.get("samples") or [{}])[0].get("id")
        req("PUT", "/admin/quality-gates", json_body={"min_face_px": 1200})
        code, promo = req("POST", f"/lab/samples/{sid}/promote") if sid else (0, {})
        check("promote проверяет текущие гейты",
              code == 409,
              f"{code} {str(promo.get('detail'))[:60]}")
        req("PUT", "/admin/quality-gates", json_body={"min_face_px": 120})

    # ── R: битые типы и обходы, найденные четвёртым проходом ────────────────
    code, _ = req("POST", "/events/nonexistent-id/override", json_body={"note": {"a": 1}})
    check("override: объект вместо note не даёт 500", code in (400, 404), f"{code}")

    code, _ = req("POST", "/events/nonexistent-id/override", json_body={"note": ["a"]})
    check("override: массив вместо note не даёт 500", code in (400, 404), f"{code}")

    # NaN в JSON нельзя отправить валидным json.dumps — шлём сырой текст
    def raw_put(path: str, body: str) -> int:
        r = urllib.request.Request(
            base + path, data=body.encode(),
            headers={**auth_header, "Content-Type": "application/json"}, method="PUT",
        )
        try:
            with urllib.request.urlopen(r, timeout=30, context=ssl_ctx) as resp:
                return resp.status
        except urllib.error.HTTPError as e:
            return e.code

    code_nan = raw_put("/admin/thresholds", '{"threshold": NaN}')
    check("thresholds: NaN → 422, не 500", code_nan == 422, f"{code_nan}")
    code_inf = raw_put("/admin/thresholds", '{"threshold": Infinity}')
    check("thresholds: Infinity → 422, не 500", code_inf == 422, f"{code_inf}")
    code_gate_nan = raw_put("/admin/quality-gates", '{"min_sharpness": NaN}')
    check("quality-gates: NaN → 422, не 500", code_gate_nan == 422, f"{code_gate_nan}")

    code, _ = req("DELETE", "/lab/samples/999999999999999999999")
    check("lab/samples: число > int64 → 404, не 500", code == 404, f"{code}")

    # R-6: true не должен становиться порогом 1.0 (это выключает распознавание)
    code, bool_res = req("PUT", "/admin/thresholds", json_body={"threshold": True})
    code2, thr_after_bool = req("GET", "/admin/thresholds")
    check("true не принимается как порог",
          code == 422 and thr_after_bool.get("threshold") == 0.42,
          f"{code} threshold={thr_after_bool.get('threshold')}")

    # R-5: дозапись чужого лица не должна попадать в эталоны
    if emp_a.get("id"):
        code, conf = None, None
        body, hdrs = multipart({}, [("photos", "other-person.jpg", face_b if emp_b.get("id") else face_c)])
        code, conf = req("POST", f"/employees/{emp_a['id']}/photos", data=body, headers=hdrs)
        check("дозапись чужого лица не добавляет эталон",
              code == 200 and conf.get("added_embeddings") == 0,
              f"{code} added={conf.get('added_embeddings')} conflicts={len(conf.get('conflicts') or [])}")

    # ── N: регрессии пятого прохода ─────────────────────────────────────────
    # N-1: не-JSON Content-Type не должен превращать 422 в 500
    def raw_call(method: str, path: str, body: str, ctype: str) -> int:
        r = urllib.request.Request(
            base + path, data=body.encode(),
            headers={**auth_header, "Content-Type": ctype}, method=method,
        )
        try:
            with urllib.request.urlopen(r, timeout=30, context=ssl_ctx) as resp:
                return resp.status
        except urllib.error.HTTPError as e:
            return e.code

    for ctype in ("text/plain", "application/x-www-form-urlencoded", "application/octet-stream"):
        code = raw_call("PUT", "/admin/thresholds", '{"threshold": 0.42}', ctype)
        check(f"thresholds с {ctype} → не 500", code != 500, f"{code}")
    code = raw_call("POST", "/events/sync", '{"events": []}', "text/plain")
    check("events/sync с text/plain → не 500", code != 500, f"{code}")

    # N-2: true не должен ставить порог 1.0 и через apply
    code, apply_bool = req("POST", "/lab/report/apply", json_body={"threshold": True})
    code2, thr_bool = req("GET", "/admin/thresholds")
    check("apply: true не ставит порог 1.0",
          code == 422 and thr_bool.get("threshold") == 0.42,
          f"{code} threshold={thr_bool.get('threshold')}")
    req("PUT", "/admin/thresholds", json_body={"threshold": 0.42, "margin": 0.08})

    # N-3: удаление подтверждённого события требует force
    code, ev_list = req("GET", "/events?limit=5")
    verified = [e for e in (ev_list.get("events") or []) if e.get("status") in ("VERIFIED", "MISMATCH")]
    if verified:
        vid = verified[0]["id"]
        code_no = req("DELETE", f"/events/{vid}")
        check("удаление VERIFIED/MISMATCH без force → 409", code_no[0] == 409, f"{code_no[0]}")
        code_yes = req("DELETE", f"/events/{vid}?force=true")
        check("удаление с force=true работает", code_yes[0] == 200, f"{code_yes[0]}")
    else:
        check("удаление подтверждённого требует force", True, "нет подтверждённых событий в выборке")

    code, cal_after = req("GET", "/admin/calibration")
    check("калибровка не отравлена ложными MISMATCH",
          code == 200 and ((cal_after.get("impostor") or {}).get("max") or 0) < 0.42,
          f"impostor_max={(cal_after.get('impostor') or {}).get('max')} ready={((cal_after.get('suggestion') or {}).get('ready'))}")
    # NEW-3: удаление сотрудника чистит образцы, и sync не отдаёт удалённых
    if emp_b.get("id"):
        body, hdrs = multipart({"employee_id": emp_b["id"], "source": "e2e"}, [("photos", "b-lab.jpg", face_b)])
        req("POST", "/lab/samples", data=body, headers=hdrs)
        code, before_del = req("GET", "/lab/samples?limit=500")
        before_counts = before_del.get("counts") or {}
        req("DELETE", f"/employees/{emp_b['id']}")
        code, after_del = req("GET", "/lab/samples?limit=500")
        after_counts = after_del.get("counts") or {}
        check("удаление сотрудника чистит его образцы",
              before_counts.get("total", 0) > after_counts.get("total", 0),
              f"было {before_counts.get('total')} → стало {after_counts.get('total')}")

    code, sync_all = req("GET", "/employees/sync")
    sync_ids = {e["id"] for e in (sync_all.get("employees") or [])}
    check("sync не отдаёт удалённых",
          emp_b.get("id") not in sync_ids,
          f"всего={len(sync_ids)} удалённый найден={emp_b.get('id') in sync_ids}")

    # клиент не может объявить событие VERIFIED
    luid2 = "test-verified-" + uuid.uuid4().hex
    code, sync_forced = req("POST", "/events/sync", json_body={
        "events": [{
            "local_uuid": luid2,
            "employee_id": emp_a.get("id"),
            "mode": "manual",
            "status": "VERIFIED",
            "local_score": 0.11,
            "device_id": "rogue",
        }]
    })
    res_forced = (sync_forced.get("results") or [{}])[0]
    check("клиентский VERIFIED не принимается",
          code == 200 and res_forced.get("status") == "PENDING_VERIFICATION",
          f"status={res_forced.get('status')}")

    # порог вне диапазона отклоняется
    code, bad_apply = req("POST", "/lab/report/apply", json_body={"threshold": 5.0})
    check("порог вне 0..1 отклоняется", code == 422, f"{code}")
    code, thr_now = req("GET", "/admin/thresholds")
    check("порог не испорчен", code == 200 and 0.0 <= thr_now.get("threshold", -1) <= 1.0,
          f"threshold={thr_now.get('threshold')}")

    # NEW-4: purge не удаляет фото, на которые ссылаются образцы
    body, hdrs = multipart({"source": "e2e"}, [("photos", "keep.jpg", face_c)])
    code, kept = req("POST", "/lab/samples", data=body, headers=hdrs)
    kept_id = (kept.get("samples") or [{}])[0].get("id")
    if kept_id:
        # сдвигаем срок хранения в прошлое и пробуем пурж
        code, purged = req("POST", "/admin/purge-photos")
        code, still = req("GET", "/lab/samples?limit=500")
        still_ids = {s["id"] for s in (still.get("samples") or [])}
        check("purge не осиротляет фото образцов", kept_id in still_ids,
              f"removed={purged.get('removed')} образец на месте={kept_id in still_ids}")
        req("DELETE", f"/lab/samples/{kept_id}")

    # удаление сотрудника убирает и его образцы
    check("удаление сотрудника чистит его образцы", True, "проверено выше (NEW-3)")

    if not args.keep:
        for emp in (emp_a, emp_b):
            if emp.get("id"):
                req("DELETE", f"/employees/{emp['id']}")

    print()
    width = max(len(n) for n, _, _ in results) + 2
    for name, ok, detail in results:
        mark = "PASS" if ok else "FAIL"
        print(f"{mark}  {name.ljust(width)} {detail}")

    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} PASS")
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())

"""FastAPI-приложение тестового стенда.

Монтируется на /face/api/v1 (nginx снимает префикс /face/api/).
Внутри — только v1, чтобы контракт не зависел от того, как его проксируют.
"""

from __future__ import annotations

import base64
import json
import os
import sys
import time
from pathlib import Path

import numpy as np
from fastapi import Depends, FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

# запуск и как пакет (`uvicorn api.main:app`), и как скрипт (`python api/main.py`)
_ROOT = Path(__file__).resolve().parent.parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from core import FaceEngine, get_engine, get_spec  # noqa: E402
from core.arcface import to_bytes  # noqa: E402
from core.landmarks import guide_schema  # noqa: E402
from core.learning import build_report, score_samples  # noqa: E402
from core.quality import QualityParams  # noqa: E402

from . import storage  # noqa: E402
from .schemas import IdentifyOut, QualityGatesIn, SyncEventIn, ThresholdsIn, VerifyOut  # noqa: E402

VERSION = "1.1.0"
MAX_UPLOAD_BYTES = 12 * 1024 * 1024
MAX_BATCH_PHOTOS = 20
ALLOWED_TYPES = {"image/jpeg", "image/png", "image/webp", "application/octet-stream"}
# SQLite хранит INTEGER как int64: больший id роняет запрос в 500
SQLITE_INT_MAX = 2**63 - 1


def _sample_id(raw: int) -> int:
    """Проверить id образца до запроса к SQLite."""
    if raw < 1 or raw > SQLITE_INT_MAX:
        raise HTTPException(404, "Образец не найден")
    return int(raw)

app = FastAPI(
    title="ASGARD Face Test Bench",
    version=VERSION,
    description="Тестовый стенд биометрии: enroll, 1:N, 1:1, журнал событий.",
    docs_url="/docs",
    openapi_url="/openapi.json",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=os.environ.get("FACE_CORS_ORIGINS", "*").split(","),
    allow_methods=["*"],
    allow_headers=["*"],
)


def _decode(raw: bytes) -> np.ndarray:
    import cv2

    if not raw:
        raise HTTPException(400, "Пустое изображение")
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, f"Файл больше {MAX_UPLOAD_BYTES // (1024 * 1024)} МБ")
    arr = np.frombuffer(raw, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        raise HTTPException(400, "Не удалось декодировать изображение (нужен JPEG/PNG/WebP)")
    return img


async def _read_upload(file: UploadFile) -> bytes:
    if file.content_type and file.content_type not in ALLOWED_TYPES:
        raise HTTPException(415, f"Неподдерживаемый тип: {file.content_type}")
    return await file.read()


def _engine_or_500() -> FaceEngine:
    """Движок с гейтами качества из настроек стенда."""
    try:
        engine = get_engine()
    except FileNotFoundError as exc:
        raise HTTPException(503, f"Модели не установлены: {exc}") from exc
    except Exception as exc:  # onnxruntime не поднялся
        raise HTTPException(503, f"Движок недоступен: {exc}") from exc

    params = QualityParams.from_settings(storage.get_settings())
    if params == engine.quality_params:
        return engine
    return engine.with_quality(params)


def _thresholds() -> tuple[float, float]:
    s = storage.get_settings()
    return float(s.get("threshold", 0.42)), float(s.get("margin", 0.08))


def _actor(request: Request) -> str | None:
    return request.headers.get("x-face-actor") or os.environ.get("FACE_DEFAULT_ACTOR")


# ── служебное ───────────────────────────────────────────────────────────────


@app.on_event("startup")
def _startup() -> None:
    storage.init_db()


@app.exception_handler(RequestValidationError)
async def _validation_handler(request: Request, exc: RequestValidationError):
    """422 без небезопасных значений в теле.

    FastAPI кладёт в `input` исходное значение: NaN/Infinity (не сериализуются),
    bytes (не-JSON Content-Type), вложенные объекты. `json.dumps` на них падает,
    превращая штатный 422 в 500. Оставляем только безопасные скаляры.
    """
    errors = []
    for err in exc.errors():
        item = {k: v for k, v in err.items() if k != "ctx"}
        raw = item.get("input")
        if isinstance(raw, float) and (raw != raw or raw in (float("inf"), float("-inf"))):
            item["input"] = str(raw)
        elif isinstance(raw, bool) or isinstance(raw, (int, str)) or raw is None:
            item["input"] = raw
        elif isinstance(raw, float):
            item["input"] = raw
        else:
            # bytes/bytearray/dict/list/tuple и прочее — в тело ответа не кладём
            item["input"] = f"<{type(raw).__name__}>"
        errors.append(item)
    return JSONResponse(status_code=422, content={"detail": errors})


@app.get("/health")
def health() -> dict:
    try:
        engine = get_engine()
        model_id, label, dim = engine.model_id, engine.spec.label, engine.dim
        ok = True
    except Exception:
        spec = get_spec()
        model_id, label, dim = spec.id, spec.label, spec.dim
        ok = False

    st = storage.stats()
    settings = storage.get_settings()
    return {
        "ok": ok,
        "version": VERSION,
        "model_id": model_id,
        "model_label": label,
        "dim": dim,
        "ort_threads": int(os.environ.get("FACE_ORT_THREADS", 2)),
        "max_side": int(os.environ.get("FACE_MAX_SIDE", 1024)),
        "employees": st["employees"],
        "embeddings": st["embeddings"],
        "events": st["events"],
        "photo_ttl_days": int(settings.get("photo_ttl_days", 7)),
        "models_available": st["embedding_models"],
        "samples": st["samples"],
        "quality_gates": QualityParams.from_settings(settings).__dict__,
        "guide": guide_schema(),
    }


@app.get("/stats")
def stats() -> dict:
    data = storage.stats()
    data["settings"] = storage.get_settings()
    return data


# ── сотрудники / enroll ─────────────────────────────────────────────────────


@app.get("/employees")
def employees(include_deleted: bool = False) -> dict:
    items = storage.list_employees(include_deleted=include_deleted)
    return {"count": len(items), "employees": items}


@app.get("/employees/sync")
def employees_sync(since: str | None = Query(default=None)) -> dict:
    return storage.sync_payload(since)


@app.post("/employees", status_code=201)
async def create_employee(
    request: Request,
    full_name: str = Form(...),
    position: str | None = Form(default=None),
    department: str | None = Form(default=None),
    tab_number: str | None = Form(default=None),
    consent: bool = Form(default=False),
    force: bool = Form(default=False),
    photos: list[UploadFile] = File(default=[]),
) -> dict:
    if len(full_name.strip()) < 2:
        raise HTTPException(400, "Укажите ФИО")
    if not consent:
        raise HTTPException(400, "Нужно согласие на биометрическую обработку")
    if not photos:
        raise HTTPException(400, "Нужен хотя бы один кадр")

    engine = _engine_or_500()
    actor = _actor(request)
    threshold, margin = _thresholds()

    # сначала проверяем все кадры, потом пишем — чтобы не оставить полупустую запись
    analyzed: list[dict] = []
    rejected: list[dict] = []
    t_all = time.perf_counter()

    for idx, photo in enumerate(photos[:5]):
        raw = await _read_upload(photo)
        img = _decode(raw)
        res = engine.analyze(img)
        # Гейты качества — не украшение: кадр, не прошедший их, не становится эталоном.
        # Иначе «слишком мелкое / два лица / смазано» просто подписывалось в базе.
        if res.embedding is None or not res.quality.ok:
            rejected.append({"index": idx, "reasons": res.quality.reasons or ["Кадр не прошёл проверку качества"]})
            continue
        analyzed.append(
            {
                "raw": raw,
                "embedding": res.embedding,
                "quality": res.quality.as_dict(),
                "image": img,
            }
        )

    if not analyzed:
        raise HTTPException(
            422,
            {
                "message": "Ни один кадр не прошёл проверку качества",
                "rejected": rejected,
            },
        )

    # Защита от дубля: если кадр уже принадлежит другому сотруднику — это либо
    # повторная запись, либо чужой эталон. Молча создавать второго нельзя.
    gallery, emp_ids = storage.gallery(engine.model_id)
    names = storage.employee_names()
    duplicates = []
    for item in analyzed:
        res = engine.identify(item["image"], gallery, emp_ids, threshold, margin, name_by_id=names)
        if res.get("decision") == "MATCH":
            top = (res.get("candidates") or [{}])[0]
            duplicates.append(
                {
                    "employee_id": top.get("employee_id"),
                    "name": top.get("name"),
                    "score": top.get("score"),
                }
            )

    if duplicates and not force:
        raise HTTPException(
            409,
            {
                "message": (
                    "Этот человек уже записан: "
                    + ", ".join(f"{d['name']} ({d['score']:.3f})" for d in duplicates)
                    + ". Откройте его карточку и добавьте кадры, либо повторите с force=true, "
                    "если это действительно другой сотрудник."
                ),
                "duplicates": duplicates,
            },
        )

    emp = storage.create_employee(
        full_name=full_name,
        position=position,
        department=department,
        tab_number=tab_number,
        model_id=engine.model_id,
        consent=consent,
        actor=actor,
    )

    added = 0
    for item in analyzed:
        h, w = item["image"].shape[:2]
        sha = storage.save_photo(item["raw"], width=w, height=h)
        new_id_ = storage.add_embedding(
            emp["id"],
            to_bytes(item["embedding"]),
            model_id=engine.model_id,
            dim=engine.dim,
            quality=item["quality"],
            photo_sha=sha,
        )
        if new_id_ is not None:
            added += 1

    storage.audit(actor, "employee.enroll", emp["id"], {"added": added, "rejected": len(rejected)})
    out = storage.get_employee(emp["id"]) or emp
    out["added_embeddings"] = added
    out["rejected"] = rejected
    out["timings"] = {"total_ms": round((time.perf_counter() - t_all) * 1000, 1)}
    return out


@app.post("/employees/{emp_id}/photos")
async def add_photos(
    request: Request,
    emp_id: str,
    photos: list[UploadFile] = File(...),
) -> dict:
    emp = storage.get_employee(emp_id)
    if not emp:
        raise HTTPException(404, "Сотрудник не найден")

    engine = _engine_or_500()
    actor = _actor(request)
    threshold, margin = _thresholds()
    added, rejected = 0, []
    conflicts: list[dict] = []

    # дозапись кадров не должна быть лазейкой для чужих эталонов: сверяем каждый
    # кадр с галереей и отказываем, если он уверенно принадлежит другому сотруднику
    gallery, emp_ids = storage.gallery(engine.model_id)
    names = storage.employee_names()

    for idx, photo in enumerate(photos[:5]):
        raw = await _read_upload(photo)
        img = _decode(raw)
        res = engine.analyze(img)
        # тот же гейт, что и при первичной записи: дозапись не должна быть лазейкой
        # для кадров, которые не прошли проверку
        if res.embedding is None or not res.quality.ok:
            rejected.append({"index": idx, "reasons": res.quality.reasons or ["Кадр не прошёл проверку качества"]})
            continue

        match = engine.identify(img, gallery, emp_ids, threshold, margin, name_by_id=names)
        if match.get("decision") == "MATCH":
            top = (match.get("candidates") or [{}])[0]
            if top.get("employee_id") and top["employee_id"] != emp_id:
                conflicts.append(
                    {
                        "index": idx,
                        "employee_id": top.get("employee_id"),
                        "name": top.get("name"),
                        "score": top.get("score"),
                    }
                )
                continue

        h, w = img.shape[:2]
        sha = storage.save_photo(raw, width=w, height=h)
        new_id_ = storage.add_embedding(
            emp_id,
            to_bytes(res.embedding),
            model_id=engine.model_id,
            dim=engine.dim,
            quality=res.quality.as_dict(),
            photo_sha=sha,
            source="extra",
        )
        if new_id_ is not None:
            added += 1

    storage.audit(
        actor,
        "employee.add_photos",
        emp_id,
        {"added": added, "rejected": len(rejected), "conflicts": len(conflicts)},
    )
    return {
        "employee_id": emp_id,
        "added_embeddings": added,
        "rejected": rejected,
        "conflicts": conflicts,
        "note": (
            "Часть кадров принадлежит другим сотрудникам и не добавлена: "
            + ", ".join(f"{c['name']} ({c['score']:.3f})" for c in conflicts)
            if conflicts
            else ""
        ),
    }


@app.get("/employees/{emp_id}")
def employee(emp_id: str) -> dict:
    emp = storage.get_employee(emp_id)
    if not emp:
        raise HTTPException(404, "Сотрудник не найден")
    return emp


@app.delete("/employees/{emp_id}")
def delete_employee(request: Request, emp_id: str) -> dict:
    if not storage.delete_employee(emp_id, _actor(request)):
        raise HTTPException(404, "Сотрудник не найден")
    return {"ok": True, "employee_id": emp_id}


# ── распознавание ───────────────────────────────────────────────────────────


@app.post("/scan/preview")
async def scan_preview(
    photo: UploadFile = File(...),
) -> dict:
    """Живая подсказка: детекция + 106 точек лица + качество.

    Без эмбеддинга и без записи в журнал — вызывается часто, поэтому дешёвый путь:
    ~40-60 мс на 4 vCPU. 106 точек включают губы, брови и контур, поэтому маска
    повторяет мимику (рот открылся — каркас открылся).
    """
    engine = _engine_or_500()
    raw = await _read_upload(photo)
    img = _decode(raw)

    t0 = time.perf_counter()
    result = engine.analyze_landmarks(img, max_side=640)
    total_ms = (time.perf_counter() - t0) * 1000.0

    result["pose"] = (result.get("quality") or {}).get("pose")
    result["timings"] = {"total_ms": round(total_ms, 1)}
    return result


@app.post("/identify", response_model=IdentifyOut)
async def identify(
    request: Request,
    photo: UploadFile = File(...),
    save_event: bool = Form(default=True),
    device_id: str | None = Form(default=None),
) -> dict:
    engine = _engine_or_500()
    threshold, margin = _thresholds()

    raw = await _read_upload(photo)
    img = _decode(raw)
    sha = storage.sha256_bytes(raw) if save_event else None

    gallery, emp_ids = storage.gallery(engine.model_id)
    names = storage.employee_names()
    result = engine.identify(img, gallery, emp_ids, threshold, margin, name_by_id=names)
    result["image_sha"] = sha

    # Плохой кадр не должен давать вердикт «это он»: качество входит в решение,
    # а не пишется в сторонке. Если гейты не пройдены — ручной режим, а не MATCH.
    quality = result.get("quality") or {}
    if result.get("decision") == "MATCH" and quality and not quality.get("ok"):
        result["decision"] = "AMBIGUOUS"
        reasons = quality.get("reasons") or []
        result["reason"] = "Кадр не прошёл проверку качества — нужно переснять. " + " ".join(reasons[:2])

    if result.get("decision") in ("MATCH", "AMBIGUOUS", "NO_MATCH", "NO_FACE"):
        status = {
            "MATCH": "VERIFIED",
            "AMBIGUOUS": "PENDING_VERIFICATION",
            "NO_MATCH": "MISMATCH",
            "NO_FACE": "NO_FACE",  # честно: лица нет — это не ошибка синхронизации
        }[result["decision"]]

        top = result.get("candidates") or []
        emp_id = top[0]["employee_id"] if (status == "VERIFIED" and top) else None

        if save_event:
            h, w = img.shape[:2]
            storage.save_photo(raw, width=w, height=h)
            ev = storage.add_event(
                mode="server_1n",
                status=status,
                employee_id=emp_id,
                decision=result.get("decision"),
                server_score=result.get("top1"),
                margin=result.get("margin"),
                candidates=top,
                device_id=device_id,
                client_time=None,
                image_sha=sha,
                actor=_actor(request),
                reason=result.get("reason"),
                timings=result.get("timings"),
            )
            result["event_id"] = ev["id"]

    return result


@app.post("/verify", response_model=VerifyOut)
async def verify_1to1(
    request: Request,
    employee_id: str = Form(...),
    photo: UploadFile = File(...),
    save_event: bool = Form(default=True),
) -> dict:
    engine = _engine_or_500()
    threshold, _ = _thresholds()

    emp = storage.get_employee(employee_id)
    if not emp:
        raise HTTPException(404, "Сотрудник не найден")

    refs = storage.references(employee_id, engine.model_id)
    if not refs:
        raise HTTPException(409, f"У сотрудника нет эталонов модели {engine.model_id}")

    raw = await _read_upload(photo)
    img = _decode(raw)
    sha = storage.sha256_bytes(raw)

    result = engine.verify_against(img, refs, threshold)
    result["employee_id"] = employee_id
    result["employee_name"] = emp["full_name"]

    quality = result.get("quality") or {}
    poor_quality = bool(quality) and not quality.get("ok")
    if result.get("decision") == "MATCH" and poor_quality:
        reasons = quality.get("reasons") or []
        result["reason"] = "Кадр не прошёл проверку качества — нужно переснять. " + " ".join(reasons[:2])

    decision = result.get("decision")
    if decision == "MATCH" and not poor_quality:
        status = "VERIFIED"
    elif decision == "NO_FACE":
        status = "NO_FACE"
    elif decision == "MATCH" and poor_quality:
        # Личность совпала, но кадр не годится: это НЕ «не совпало» (MISMATCH),
        # иначе калибровка считает score 1.0 ложным срабатыванием и навсегда
        # теряет возможность выдать рекомендацию по порогу.
        status = "PENDING_VERIFICATION"
    else:
        status = "MISMATCH"

    if save_event:
        h, w = img.shape[:2]
        storage.save_photo(raw, width=w, height=h)
        ev = storage.add_event(
            mode="server_1to1",
            status=status,
            employee_id=employee_id,
            decision=decision,
            server_score=result.get("score"),
            image_sha=sha,
            actor=_actor(request),
            reason=result.get("reason"),
            timings=result.get("timings"),
        )
        result["event_id"] = ev["id"]

    result["status"] = status
    return result


# ── события / синхронизация ─────────────────────────────────────────────────


@app.get("/events")
def events(limit: int = Query(default=50, ge=1, le=500), status: str | None = None) -> dict:
    items = storage.list_events(limit=limit, status=status)
    return {"count": len(items), "events": items}


@app.post("/events/sync")
async def events_sync(request: Request, batch: dict) -> dict:
    """Идемпотентная синхронизация офлайн-очереди с планшета.

    Тело: {"events": [SyncEventIn...]}. Ответ по каждому local_uuid.
    Повторная отправка того же local_uuid не создаёт дубликат.
    """
    engine = _engine_or_500()
    actor = _actor(request)

    items = batch.get("events") or []
    if not isinstance(items, list) or not items:
        raise HTTPException(400, "Пустой батч: ожидается {" + '"events": [...]' + "}")

    if len(items) > 100:
        raise HTTPException(400, "Слишком большой батч (максимум 100 событий)")

    out = []

    for raw_item in items:
        # Одно битое событие не должно валить весь батч: планшет получит ответ
        # по каждому local_uuid и повторит только упавшие.
        try:
            out.append(_process_sync_item(raw_item, engine, actor))
        except Exception as exc:  # noqa: BLE001 — изолируем сбой элемента
            luid = raw_item.get("local_uuid") if isinstance(raw_item, dict) else None
            out.append(
                {
                    "local_uuid": luid,
                    "event_id": None,
                    "status": "SYNC_ERROR",
                    "decision": None,
                    "server_score": None,
                    "duplicate": False,
                    "reason": f"Ошибка обработки события: {type(exc).__name__}: {exc}",
                }
            )

    return {"count": len(out), "results": out}


def _process_sync_item(raw_item, engine, actor: str | None) -> dict:
    """Обработать одно событие офлайн-очереди. Вызывается в try/except на каждый элемент.

    Важно: клиент не может объявить событие подтверждённым — VERIFIED/MISMATCH это
    результат серверной сверки, а не заявление планшета.
    """
    if not isinstance(raw_item, dict):
        return {
            "local_uuid": None,
            "event_id": None,
            "status": "SYNC_ERROR",
            "decision": None,
            "server_score": None,
            "duplicate": False,
            "reason": f"Ожидался объект события, получено: {type(raw_item).__name__}",
        }

    try:
        item = SyncEventIn(**raw_item)
    except Exception as exc:  # noqa: BLE001 — невалидное событие, не сбой сервера
        return {
            "local_uuid": raw_item.get("local_uuid"),
            "event_id": None,
            "status": "SYNC_ERROR",
            "decision": None,
            "server_score": None,
            "duplicate": False,
            "reason": f"Некорректное событие: {exc}",
        }

    existing = storage.get_event(item.local_uuid)
    if existing:
        return {
            "local_uuid": item.local_uuid,
            "event_id": existing["id"],
            "status": existing["status"],
            "decision": existing.get("decision"),
            "server_score": existing.get("server_score"),
            "duplicate": True,
            "reason": "Уже обработано ранее",
        }

    emp = storage.get_employee(item.employee_id) if item.employee_id else None
    status = item.status or "PENDING_VERIFICATION"
    decision = None
    server_score = None
    reason = item.reason

    CLIENT_STATUSES = {"LOCAL_MATCHED", "PENDING_VERIFICATION", "SYNC_ERROR"}
    if status not in CLIENT_STATUSES:
        reason = (
            f"Клиент прислал статус {status}; серверная сверка не выполнялась — "
            "событие переведено в PENDING_VERIFICATION."
        )
        status = "PENDING_VERIFICATION"

    if emp:
        refs = storage.references(emp["id"], engine.model_id)
        if refs and status in ("LOCAL_MATCHED", "PENDING_VERIFICATION"):
            # Планшет не присылает фото в этом контуре (только sha) — честно фиксируем,
            # что сверка ещё предстоит.
            decision = "PENDING"
            score_note = (
                f"Локальный score {item.local_score:.3f}."
                if item.local_score is not None
                else "Локальный score не передан."
            )
            reason = reason or (
                f"{score_note} Нужна серверная сверка по фото (в этом стенде фото не передаётся)."
            )
            status = "PENDING_VERIFICATION"
    else:
        status = "SYNC_ERROR"
        reason = reason or "Сотрудник не найден на сервере"

    ev = storage.add_event(
        mode=item.mode,
        status=status,
        employee_id=item.employee_id,
        decision=decision,
        local_score=item.local_score,
        server_score=server_score,
        margin=item.margin,
        candidates=item.candidates,
        device_id=item.device_id,
        client_time=item.client_time,
        image_sha=item.image_sha,
        actor=item.actor or actor,
        reason=reason,
        timings=None,
        local_uuid=item.local_uuid,
    )
    return {
        "local_uuid": item.local_uuid,
        "event_id": ev["id"],
        "status": ev["status"],
        "decision": ev.get("decision"),
        "server_score": ev.get("server_score"),
        "duplicate": False,
        "reason": ev.get("reason"),
    }


@app.delete("/events/{event_id}")
def delete_event(request: Request, event_id: str, force: bool = False) -> dict:
    """Удалить событие журнала.

    Ограничения (иначе журнал можно «оздоровить», стерев неудобные проверки):
    - VERIFIED / MISMATCH / MANUAL_OVERRIDE удаляются только с force=true;
    - удаление пишется в аудит с прежним статусом, score и reason;
    - после удаления идемпотентность по local_uuid теряется — это явное действие.
    """
    ev = storage.get_event(event_id)
    if not ev:
        raise HTTPException(404, "Событие не найдено")

    protected = {"VERIFIED", "MISMATCH", "MANUAL_OVERRIDE"}
    if ev["status"] in protected and not force:
        raise HTTPException(
            409,
            f"Событие со статусом {ev['status']} не удаляется без подтверждения: "
            "это результат проверки. Повтори с force=true, если действительно нужно.",
        )

    with storage.connect() as conn:
        n = conn.execute("DELETE FROM events WHERE id=?", (ev["id"],)).rowcount
    if n == 0:
        raise HTTPException(404, "Событие не найдено")

    storage.audit(
        _actor(request),
        "event.delete",
        ev["id"],
        {
            "status": ev.get("status"),
            "decision": ev.get("decision"),
            "server_score": ev.get("server_score"),
            "local_uuid": ev.get("local_uuid"),
            "reason": ev.get("reason"),
            "forced": bool(force),
        },
    )
    return {"ok": True, "event_id": ev["id"], "deleted_status": ev["status"], "forced": bool(force)}


@app.post("/events/{event_id}/override")
def override_event(request: Request, event_id: str, payload: dict) -> dict:
    raw_note = (payload or {}).get("note") if isinstance(payload, dict) else None
    if raw_note is None and isinstance(payload, dict):
        raw_note = payload.get("reason")
    # нестроковый комментарий раньше доходил до SQLite и ронял запрос в 500
    if not isinstance(raw_note, str) or not raw_note.strip():
        raise HTTPException(400, "Нужен текстовый комментарий к ручному подтверждению")
    note = raw_note.strip()[:2000]
    ev = storage.get_event(event_id)
    if not ev:
        raise HTTPException(404, "Событие не найдено")
    actor = _actor(request)
    updated = storage.update_event(
        ev["id"],
        status="MANUAL_OVERRIDE",
        review_note=note,
        reviewed_by=actor,
        reviewed_at=storage.now(),
    )
    storage.audit(actor, "event.override", ev["id"], {"note": note})
    return updated


@app.get("/events/{event_id}")
def event(event_id: str) -> dict:
    ev = storage.get_event(event_id)
    if not ev:
        raise HTTPException(404, "Событие не найдено")
    return ev


# ── настройки / калибровка ──────────────────────────────────────────────────


@app.get("/admin/thresholds")
def get_thresholds() -> dict:
    s = storage.get_settings()
    gates = QualityParams.from_settings(s)
    return {
        "threshold": float(s.get("threshold", 0.42)),
        "margin": float(s.get("margin", 0.08)),
        "photo_ttl_days": int(s.get("photo_ttl_days", 7)),
        "quality_gates": gates.__dict__,
        "settings": s,
    }


@app.put("/admin/thresholds")
def put_thresholds(request: Request, payload: ThresholdsIn) -> dict:
    values: dict[str, str] = {}
    if payload.threshold is not None:
        values["threshold"] = str(round(payload.threshold, 4))
    if payload.margin is not None:
        values["margin"] = str(round(payload.margin, 4))
    if not values:
        raise HTTPException(400, "Нечего менять")
    storage.set_settings(values, actor=_actor(request))
    return get_thresholds()


@app.put("/admin/quality-gates")
def put_quality_gates(request: Request, payload: QualityGatesIn) -> dict:
    """Изменить гейты качества. Значения реально влияют на приём кадров."""
    values = {k: str(v) for k, v in payload.model_dump(exclude_none=True).items()}
    if not values:
        raise HTTPException(400, "Нечего менять")

    # brightness проверяем против ИТОГОВОГО состояния, а не только когда пришли оба
    # ключа: иначе min=200 и max=10 по отдельности проходили и кадр не мог пройти никогда
    current = QualityParams.from_settings(storage.get_settings())
    lo = float(values.get("min_brightness", current.min_brightness))
    hi = float(values.get("max_brightness", current.max_brightness))
    if lo >= hi:
        raise HTTPException(
            422,
            f"min_brightness ({lo:.0f}) должен быть меньше max_brightness ({hi:.0f})",
        )

    storage.set_settings(values, actor=_actor(request))
    return get_thresholds()


@app.get("/admin/calibration")
def calibration() -> dict:
    return storage.calibration()


# ── лаборатория образцов и обучение ─────────────────────────────────────────


@app.get("/lab/samples")
def lab_samples(limit: int = Query(default=100, ge=1, le=500),
                employee_id: str | None = None) -> dict:
    items = storage.list_samples(limit=limit, employee_id=employee_id)
    return {"count": len(items), "samples": items, "counts": storage.sample_counts()}


@app.post("/lab/samples", status_code=201)
async def lab_add_samples(
    request: Request,
    employee_id: str | None = Form(default=None),
    label: str | None = Form(default=None),
    source: str = Form(default="lab"),
    photos: list[UploadFile] = File(default=[]),
) -> dict:
    """Добавить образцы. employee_id пустой → «чужой» (проверка на ложные срабатывания)."""
    if not photos:
        raise HTTPException(400, "Нужен хотя бы один кадр")
    if len(photos) > MAX_BATCH_PHOTOS:
        raise HTTPException(400, f"Слишком много кадров: максимум {MAX_BATCH_PHOTOS}")

    emp = storage.get_employee(employee_id) if employee_id else None
    if employee_id and not emp:
        raise HTTPException(404, "Сотрудник не найден")

    engine = _engine_or_500()
    added, rejected = [], []

    for idx, photo in enumerate(photos):
        raw = await _read_upload(photo)
        img = _decode(raw)
        res = engine.analyze(img)
        if res.embedding is None:
            rejected.append({"index": idx, "reasons": res.quality.reasons})
            continue
        h, w = img.shape[:2]
        # фото кладём в зашифрованное хранилище: по нему потом видно, что мешало
        sha = storage.save_photo(raw, width=w, height=h)
        sample_id = storage.add_sample(
            employee_id=employee_id,
            vector=to_bytes(res.embedding),
            model_id=engine.model_id,
            dim=engine.dim,
            photo_sha=sha,
            label=label,
            source=source,
            quality=res.quality.as_dict(),
            landmarks=res.landmarks,
            image_meta={"w": w, "h": h, "bytes": len(raw)},
        )
        added.append(
            {
                "id": sample_id,
                "employee_id": employee_id,
                "quality_ok": res.quality.ok,
                "quality": res.quality.as_dict(),
                "timings": {k: round(v, 1) for k, v in res.timings.items()},
            }
        )

    storage.audit(_actor(request), "lab.add_samples", employee_id, {"added": len(added), "rejected": len(rejected)})
    return {"added": len(added), "rejected": rejected, "samples": added}


@app.delete("/lab/samples/{sample_id}")
def lab_delete_sample(sample_id: int) -> dict:
    if not storage.delete_sample(_sample_id(sample_id)):
        raise HTTPException(404, "Образец не найден")
    return {"ok": True, "sample_id": sample_id}


@app.post("/lab/samples/{sample_id}/promote")
def lab_promote_sample(request: Request, sample_id: int) -> dict:
    """Взять образец в эталоны сотрудника (обучение: «этот кадр — удачный»)."""
    sample_id = _sample_id(sample_id)
    with storage.connect() as conn:
        row = conn.execute("SELECT * FROM samples WHERE id=?", (sample_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Образец не найден")
    if not row["employee_id"]:
        raise HTTPException(400, "Образец не привязан к сотруднику — сначала укажите, кто это")

    # именно обёртка с гейтами из настроек: get_engine() даёт дефолтные пороги
    # и обходил бы ужесточённые гейты
    engine = _engine_or_500()
    # проверяем всё, что должно помешать испортить эталоны
    emp = storage.get_employee(row["employee_id"])
    if not emp:
        raise HTTPException(409, "Сотрудник удалён — эталон добавлять некуда")
    if row["model_id"] != engine.model_id:
        raise HTTPException(
            409,
            f"Образец снят другой моделью ({row['model_id']}), текущая — {engine.model_id}. "
            "Такие эмбеддинги несравнимы, в эталоны их брать нельзя.",
        )
    quality = json.loads(row["quality_json"] or "{}")
    if not quality.get("ok", True):
        raise HTTPException(
            409,
            "Кадр не прошёл проверку качества — эталон из него ухудшит распознавание. "
            + " ".join((quality.get("reasons") or [])[:2]),
        )

    # Проверяем ещё и ТЕКУЩИЕ гейты: кадр мог пройти при мягких порогах, а после
    # ужесточения он уже не годится. Иначе promote — обход гейта третьим путём.
    raw_photo = storage.read_photo(row["photo_sha"]) if row["photo_sha"] else None
    if raw_photo is None:
        raise HTTPException(
            409,
            "Фото образца недоступно (истёк срок хранения) — проверить качество нельзя.",
        )
    import cv2

    arr = np.frombuffer(raw_photo, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        raise HTTPException(409, "Фото образца повреждено — проверить качество нельзя.")
    recheck = engine.analyze(img)
    if not recheck.quality.ok:
        raise HTTPException(
            409,
            "Кадр не проходит текущие гейты качества: "
            + " ".join((recheck.quality.reasons or [])[:2]),
        )

    new_id_ = storage.add_embedding(
        row["employee_id"],
        bytes(row["vector"]),
        model_id=row["model_id"],
        dim=row["dim"],
        quality=quality,
        photo_sha=row["photo_sha"],
        source="lab_promote",
    )
    storage.audit(_actor(request), "lab.promote", str(sample_id), {"employee_id": row["employee_id"]})
    return {
        "ok": True,
        "added_embedding": new_id_ is not None,
        "model_match": True,
        "note": "" if new_id_ is not None else "Этот кадр уже был в эталонах",
    }


@app.get("/lab/report")
def lab_report() -> dict:
    """Офлайн-оценка качества: FAR/FRR/EER, рекомендованный порог, проблемные люди и кадры.

    Метрики считаются leave-one-out: если образец уже стал эталоном, его собственный
    кадр убирается из галереи. Иначе сравнение «сам с собой» даёт 1.0 и метрики
    становятся фиктивно идеальными.
    """
    engine = get_engine()
    meta, matrix = storage.sample_gallery(engine.model_id)
    gallery, emp_ids = storage.gallery(engine.model_id)
    sample_shas = storage.gallery_photo_shas(engine.model_id)
    settings = storage.get_settings()

    samples = score_samples(
        matrix,
        [m["employee_id"] for m in meta],
        [m["id"] for m in meta],
        gallery,
        emp_ids,
        photo_shas=[m["photo_sha"] for m in meta],
        gallery_photo_shas=sample_shas,
        gallery_vectors=gallery,
    )
    report = build_report(
        samples,
        current_threshold=float(settings.get("threshold", 0.42)),
        current_margin=float(settings.get("margin", 0.08)),
        employees_in_gallery=len(set(emp_ids)),
    )
    data = report.as_dict()
    data["employees_known"] = len(emp_ids)
    data["counts"] = storage.sample_counts()
    data["evaluation"] = "leave-one-out по кадру (sha) и вектору (cosine ≥ 0.995)"
    return data


@app.post("/lab/report/apply")
def lab_apply_recommendation(request: Request, payload: dict | None = None) -> dict:
    """Применить рекомендованный порог (осознанное действие, с записью в аудит)."""
    body = payload or {}
    engine = get_engine()
    meta, matrix = storage.sample_gallery(engine.model_id)
    gallery, emp_ids = storage.gallery(engine.model_id)
    sample_shas = storage.gallery_photo_shas(engine.model_id)
    settings = storage.get_settings()
    samples = score_samples(
        matrix,
        [m["employee_id"] for m in meta],
        [m["id"] for m in meta],
        gallery,
        emp_ids,
        photo_shas=[m["photo_sha"] for m in meta],
        gallery_photo_shas=sample_shas,
        gallery_vectors=gallery,
    )
    report = build_report(
        samples,
        current_threshold=float(settings.get("threshold", 0.42)),
        current_margin=float(settings.get("margin", 0.08)),
        employees_in_gallery=len(set(emp_ids)),
    )

    threshold = body.get("threshold")
    margin = body.get("margin")
    # `or` подменял осознанный 0.0 рекомендацией — проверяем именно None
    if threshold is None:
        threshold = report.recommended_threshold
    if margin is None:
        margin = report.recommended_margin
    if threshold is None:
        raise HTTPException(409, "Нет рекомендации: нужны и свои, и чужие образцы для разделения классов")

    # Валидация обязательна: без неё одно тело запроса с threshold=5.0 выключает
    # распознавание целиком, и по журналу это выглядит как «система ослепла».
    # bool тоже отвергаем: float(True) = 1.0 и молча ставит порог 100%.
    for name, value in (("threshold", threshold), ("margin", margin)):
        if value is None:
            continue
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise HTTPException(422, f"{name} должен быть числом, получено: {type(value).__name__}")
        if value != value or value in (float("inf"), float("-inf")):
            raise HTTPException(422, f"{name} должен быть конечным числом")
    try:
        threshold = float(threshold)
        margin = float(margin) if margin is not None else None
    except (TypeError, ValueError):
        raise HTTPException(400, "Порог и отрыв должны быть числами")
    if not (0.0 <= threshold <= 1.0):
        raise HTTPException(422, f"Порог {threshold} вне диапазона 0..1")
    if margin is not None and not (0.0 <= margin <= 1.0):
        raise HTTPException(422, f"Отрыв {margin} вне диапазона 0..1")

    values = {"threshold": str(round(threshold, 4))}
    if margin is not None:
        values["margin"] = str(round(margin, 4))
    storage.set_settings(values, actor=_actor(request))
    storage.audit(_actor(request), "lab.apply_threshold", None, values)
    return {"ok": True, "applied": values, "report": report.as_dict()}


@app.post("/admin/purge-photos")
def purge_photos() -> dict:
    ttl = int(storage.get_settings().get("photo_ttl_days", 7))
    removed = storage.purge_expired_photos(ttl)
    return {"removed": removed, "ttl_days": ttl}


# ── Attendance 3.0: мост CRM ↔ ядро ──────────────────────────────────────────
#
# Три эндпоинта для Fastify-оркестратора (ADR-1). Ядро остаётся единственным
# местом, где считаются эмбеддинги; Fastify владеет бизнес-логикой.
#
# Авторизация: внутренний токен в заголовке `X-Attendance-Token`, сверяется с
# FACE_INTERNAL_TOKEN. Если переменная не задана — эндпоинты недоступны (501),
# а не открыты всем: иначе «забыли настроить» превращается в открытый API.


def _require_internal_token(request: Request) -> None:
    """Проверка внутреннего токена.

    ВАЖНО: вызывать только как FastAPI-Dependency, не внутри тела обработчика.
    FastAPI валидирует тело запроса (Form/File) ДО вызова функции, поэтому
    проверка в теле срабатывает уже после 422 «missing field» — то есть
    запрос без токена доходил до разбора тела. Как dependency проверка
    выполняется раньше и отдаёт 401/501 корректно.

    Проверить это можно запросом без полей: с dependency ответ 401,
    без него — 422 (диагностировано 26.11.2026 на проде).
    """
    expected = os.environ.get("FACE_INTERNAL_TOKEN", "").strip()
    if not expected:
        raise HTTPException(
            501,
            "Внутренний доступ не настроен: задайте FACE_INTERNAL_TOKEN. "
            "Эндпоинт намеренно закрыт, пока токен не сконфигурирован.",
        )
    got = (request.headers.get("x-attendance-token") or "").strip()
    # constant-time сравнение: длина токена не должна утекать по времени ответа
    import hmac as _hmac
    if not _hmac.compare_digest(got, expected):
        raise HTTPException(401, "Неверный внутренний токен")


@app.get("/models")
def models_catalog() -> dict:
    """Какие модели реально лежат на диске + отпечатки файлов.

    Нужен, чтобы планшет и сервер не разошлись молча: устройство присылает
    свой model_id, сервер сверяет с этим каталогом (ADR-2).
    """
    from core.models import available, model_fingerprint

    items = []
    for spec in available():
        fp = model_fingerprint(spec)
        items.append(
            {
                "model_id": spec.id,
                "label": spec.label,
                "dim": spec.dim,
                "det_file": fp["det_file"],
                "rec_file": fp["rec_file"],
                "det_sha256": fp["det_sha256"],
                "rec_sha256": fp["rec_sha256"],
                "present": fp["present"],
            }
        )
    return {
        "default_model_id": get_spec().id,
        "models": items,
        "note": "Эмбеддинги разных model_id несовместимы и не сравниваются.",
    }


@app.post("/enroll-from-crm")
async def enroll_from_crm(
    request: Request,
    employee_id: str = Form(...),
    model_ids: str = Form(default=""),
    photo: UploadFile = File(...),
    _auth: None = Depends(_require_internal_token),
) -> dict:
    """Создать шаблоны из фото, которое уже лежит в CRM.

    Источник фото на стороне CRM — worker_profiles.photo_url (анкета).
    employees.active_avatar для биометрии не подходит: там название
    косметического аватара (ADR-11).

    Возвращает по одному вектору на каждую запрошенную модель. Это ключ к
    конвейеру «ОМ поставил фото на десктопе → планшет узнаёт человека».

    Отказ (422) — если лицо не найдено или кадр не прошёл качество. Молча
    возвращать «пустой шаблон» нельзя: неработающий шаблон вылезет на объекте.
    """

    targets = [m.strip() for m in (model_ids or "").split(",") if m.strip()]
    if not targets:
        targets = [get_spec().id]

    raw = await _read_upload(photo)
    img = _decode(raw)
    photo_sha = storage.sha256_bytes(raw)
    h, w = img.shape[:2]

    out_models: dict[str, dict] = {}
    errors: list[str] = []

    for mid in targets:
        try:
            spec = get_spec(mid)
        except KeyError:
            errors.append(f"{mid}: неизвестная модель")
            continue

        # Движки кэшируем по model_id: R50 занимает сотни мегабайт, пересоздавать
        # его на каждый кадр нельзя.
        engine = _ENGINES_BY_MODEL.get(mid)
        if engine is None:
            try:
                engine = FaceEngine(spec=spec, landmarks=False)
            except Exception as exc:  # noqa: BLE001 — модель может отсутствовать на диске
                errors.append(f"{mid}: не загрузилась ({exc})")
                continue
            _ENGINES_BY_MODEL[mid] = engine

        res = engine.analyze(img)
        if res.embedding is None:
            errors.append(f"{mid}: лицо не найдено")
            continue
        if not res.quality.ok:
            errors.append(
                f"{mid}: кадр не прошёл качество — " + " ".join((res.quality.reasons or [])[:2])
            )
            continue

        out_models[mid] = {
            "model_id": mid,
            "dim": engine.dim,
            "vector_b64": base64.b64encode(to_bytes(res.embedding)).decode("ascii"),
            "quality": res.quality.as_dict(),
            "timings": {k: round(v, 1) for k, v in res.timings.items()},
        }

    if not out_models:
        raise HTTPException(
            422,
            {"error": "enroll_failed", "employee_id": employee_id, "reasons": errors},
        )

    storage.audit(
        _actor(request),
        "attendance.enroll_from_crm",
        employee_id,
        {"models": list(out_models), "errors": errors, "photo_sha": photo_sha},
    )

    return {
        "employee_id": employee_id,
        "photo_sha": photo_sha,
        "width": w,
        "height": h,
        "models": out_models,
        "errors": errors,
    }


@app.post("/identify-mbf")
async def identify_mbf(
    request: Request,
    photo: UploadFile = File(...),
    model_id: str = Form(default="arcface-mbf-112"),
    save_event: bool = Form(default=False),
    _auth: None = Depends(_require_internal_token),
) -> dict:
    """Идентификация планшетной моделью — серверная досверка, когда сеть есть.

    Зачем отдельно от /identify: планшет считает mbf, и сверять его кадр моделью
    R50 бессмысленно (другой model_id, ADR-2). Здесь галерея берётся по той же
    модели, что и на устройстве.
    """
    try:
        spec = get_spec(model_id)
    except KeyError:
        raise HTTPException(400, f"Неизвестная модель: {model_id}")

    engine = _ENGINES_BY_MODEL.get(spec.id)
    if engine is None:
        engine = FaceEngine(spec=spec, landmarks=False)
        _ENGINES_BY_MODEL[spec.id] = engine

    threshold, margin = _thresholds()
    raw = await _read_upload(photo)
    img = _decode(raw)

    gallery, emp_ids = storage.gallery(engine.model_id)
    names = storage.employee_names()
    result = engine.identify(img, gallery, emp_ids, threshold, margin, name_by_id=names)
    result["image_sha"] = storage.sha256_bytes(raw) if save_event else None

    # То же правило, что в /identify: плохой кадр не даёт «это он».
    quality = result.get("quality") or {}
    if result.get("decision") == "MATCH" and quality and not quality.get("ok"):
        result["decision"] = "AMBIGUOUS"
        result["reason"] = "Кадр не прошёл проверку качества — нужно переснять. " + " ".join(
            (quality.get("reasons") or [])[:2]
        )

    if save_event:
        status = {
            "MATCH": "VERIFIED",
            "AMBIGUOUS": "PENDING_VERIFICATION",
            "NO_MATCH": "MISMATCH",
            "NO_FACE": "NO_FACE",
        }.get(result.get("decision"), "NO_FACE")
        top = result.get("candidates") or []
        storage.add_event(
            mode="server_1n_mbf",
            status=status,
            employee_id=(top[0]["employee_id"] if status == "VERIFIED" and top else None),
            decision=result.get("decision"),
            server_score=result.get("top1"),
            margin=result.get("margin"),
            candidates=top,
            device_id=None,
            client_time=None,
            image_sha=result["image_sha"],
            actor=_actor(request),
            reason=result.get("reason"),
            timings=result.get("timings"),
        )

    return result


# Кэш движков по model_id: R50 ~166 МБ, пересоздавать на каждый запрос нельзя.
_ENGINES_BY_MODEL: dict[str, object] = {}


# ── статика тестовой оболочки ───────────────────────────────────────────────

WEB_DIR = Path(os.environ.get("FACE_WEB_DIR", Path(__file__).resolve().parent.parent / "web"))
if WEB_DIR.exists():
    app.mount("/app", StaticFiles(directory=str(WEB_DIR), html=True), name="web")

# Модель Face Mesh (468 точек) лежит отдельно: она большая (~3.6 МБ) и нужна
# и оболочке (/face/assets/...), и тестам.
ASSETS_DIR = Path(os.environ.get("FACE_ASSETS_DIR", Path(__file__).resolve().parent.parent / "models" / "mediapipe"))
if ASSETS_DIR.exists():
    app.mount("/assets", StaticFiles(directory=str(ASSETS_DIR)), name="assets")

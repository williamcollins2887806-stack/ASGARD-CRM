"""SQLite-хранилище стенда: сотрудники, эталоны, события, пороги, аудит.

Изолировано от БД CRM. WAL, foreign keys, синхронный режим NORMAL.
Все отметки времени — ISO-8601 UTC.
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from . import crypto

DB_PATH = Path(os.environ.get("FACE_DB_PATH", Path(__file__).resolve().parent.parent / "data" / "face.sqlite"))
PHOTOS_DIR = Path(os.environ.get("FACE_PHOTOS_DIR", Path(__file__).resolve().parent.parent / "data" / "photos"))

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS employees (
  id            TEXT PRIMARY KEY,
  full_name     TEXT NOT NULL,
  position      TEXT,
  department    TEXT,
  tab_number    TEXT,
  status        TEXT NOT NULL DEFAULT 'active',
  model_id      TEXT NOT NULL,
  consent_at    TEXT,
  version       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  deleted_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_employees_updated ON employees(updated_at);

CREATE TABLE IF NOT EXISTS embeddings (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id   TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  model_id      TEXT NOT NULL,
  dim           INTEGER NOT NULL,
  vector        BLOB NOT NULL,
  quality_json  TEXT,
  photo_sha     TEXT,
  source        TEXT NOT NULL DEFAULT 'enroll',
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_emb_employee ON embeddings(employee_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_emb_sha ON embeddings(employee_id, photo_sha);

CREATE TABLE IF NOT EXISTS photos (
  sha256        TEXT PRIMARY KEY,
  path          TEXT NOT NULL,
  bytes         INTEGER NOT NULL,
  width         INTEGER,
  height        INTEGER,
  created_at    TEXT NOT NULL,
  expires_at    TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id             TEXT PRIMARY KEY,
  local_uuid     TEXT UNIQUE,
  employee_id    TEXT,
  mode           TEXT NOT NULL,
  status         TEXT NOT NULL,
  decision       TEXT,
  local_score    REAL,
  server_score   REAL,
  margin         REAL,
  top_candidates TEXT,
  device_id      TEXT,
  client_time    TEXT,
  server_time    TEXT NOT NULL,
  image_sha      TEXT,
  actor          TEXT,
  reason         TEXT,
  timings_json   TEXT,
  review_note    TEXT,
  reviewed_by    TEXT,
  reviewed_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_time ON events(server_time DESC);
CREATE INDEX IF NOT EXISTS idx_events_status ON events(status);

CREATE TABLE IF NOT EXISTS audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  actor       TEXT,
  action      TEXT NOT NULL,
  target      TEXT,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at DESC);

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Образцы для обучения/аудита: снимок, для кого он сделан (NULL = «чужой»),
-- эмбеддинг и качество. Не участвуют в 1:N, пока не добавлены как эталон.
CREATE TABLE IF NOT EXISTS samples (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id   TEXT REFERENCES employees(id) ON DELETE CASCADE,
  model_id      TEXT NOT NULL,
  dim           INTEGER NOT NULL,
  vector        BLOB NOT NULL,
  photo_sha     TEXT,
  label         TEXT,
  source        TEXT NOT NULL DEFAULT 'lab',
  quality_json  TEXT,
  landmarks_json TEXT,
  image_meta    TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_samples_employee ON samples(employee_id);
CREATE INDEX IF NOT EXISTS idx_samples_created ON samples(created_at DESC);
"""

DEFAULT_SETTINGS = {
    "threshold": "0.42",
    "margin": "0.08",
    "photo_ttl_days": "7",
    # гейты качества — читаются ядром, а не лежат «на бумаге».
    # Значения рассчитаны на дешёвые смартфоны и съёмку под 45°.
    "min_face_px": "90",
    "min_sharpness": "45",
    "min_det_score": "0.45",
    "min_brightness": "25",
    "max_brightness": "240",
    "max_yaw": "60",
    "max_roll": "35",
    "max_pitch": "30",
}


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def new_id() -> str:
    return str(uuid.uuid4())


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def ensure_dirs() -> None:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    PHOTOS_DIR.mkdir(parents=True, exist_ok=True)


@contextmanager
def connect():
    ensure_dirs()
    conn = sqlite3.connect(str(DB_PATH), timeout=15, isolation_level=None)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA synchronous=NORMAL")
        yield conn
    finally:
        conn.close()


def init_db() -> None:
    ensure_dirs()
    with connect() as conn:
        conn.executescript(SCHEMA)
        for k, v in DEFAULT_SETTINGS.items():
            conn.execute(
                "INSERT OR IGNORE INTO settings(key, value, updated_at) VALUES (?,?,?)",
                (k, v, now()),
            )


# ── settings ────────────────────────────────────────────────────────────────


def get_settings() -> dict[str, str]:
    with connect() as conn:
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
    return {r["key"]: r["value"] for r in rows}


def get_float(key: str, default: float) -> float:
    try:
        return float(get_settings().get(key, default))
    except (TypeError, ValueError):
        return default


def set_settings(values: dict[str, str], actor: str | None = None) -> dict[str, str]:
    ts = now()
    with connect() as conn:
        for k, v in values.items():
            conn.execute(
                "INSERT INTO settings(key, value, updated_at) VALUES (?,?,?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                (k, str(v), ts),
            )
        conn.execute(
            "INSERT INTO audit(at, actor, action, target, detail_json) VALUES (?,?,?,?,?)",
            (ts, actor, "settings.update", "settings", json.dumps(values, ensure_ascii=False)),
        )
    return get_settings()


# ── photos ──────────────────────────────────────────────────────────────────


def save_photo(raw: bytes, *, width: int | None = None, height: int | None = None) -> str:
    """Шифрует и кладёт фото на диск. Возвращает sha256 исходника."""
    ensure_dirs()
    digest = sha256_bytes(raw)
    target = PHOTOS_DIR / f"{digest}.bin"
    if not target.exists():
        blob = crypto.encrypt(raw)
        tmp = target.with_suffix(".tmp")
        tmp.write_bytes(blob)
        os.chmod(tmp, 0o600)
        tmp.replace(target)

    with connect() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO photos(sha256, path, bytes, width, height, created_at) VALUES (?,?,?,?,?,?)",
            (digest, str(target), len(raw), width, height, now()),
        )
    return digest


def read_photo(digest: str) -> bytes | None:
    with connect() as conn:
        row = conn.execute("SELECT path FROM photos WHERE sha256=?", (digest,)).fetchone()
    if not row:
        return None
    path = Path(row["path"])
    if not path.exists():
        return None
    return crypto.decrypt(path.read_bytes())


# ── employees ───────────────────────────────────────────────────────────────


def create_employee(
    *,
    full_name: str,
    position: str | None,
    department: str | None,
    tab_number: str | None,
    model_id: str,
    consent: bool,
    actor: str | None,
) -> dict:
    ts = now()
    emp_id = new_id()
    with connect() as conn:
        conn.execute(
            "INSERT INTO employees(id, full_name, position, department, tab_number, model_id, "
            "consent_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
            (emp_id, full_name.strip(), position, department, tab_number, model_id,
             ts if consent else None, ts, ts),
        )
        conn.execute(
            "INSERT INTO audit(at, actor, action, target, detail_json) VALUES (?,?,?,?,?)",
            (ts, actor, "employee.create", emp_id, json.dumps({"full_name": full_name}, ensure_ascii=False)),
        )
    return get_employee(emp_id)  # type: ignore[return-value]


def get_employee(emp_id: str) -> dict | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM employees WHERE id=? AND deleted_at IS NULL", (emp_id,)).fetchone()
        if not row:
            return None
        count = conn.execute(
            "SELECT COUNT(*) c FROM embeddings WHERE employee_id=? AND model_id=?",
            (emp_id, row["model_id"]),
        ).fetchone()["c"]
    out = dict(row)
    out["embeddings"] = count
    return out


def list_employees(include_deleted: bool = False) -> list[dict]:
    q = "SELECT * FROM employees"
    if not include_deleted:
        q += " WHERE deleted_at IS NULL"
    q += " ORDER BY full_name"
    with connect() as conn:
        rows = conn.execute(q).fetchall()
        counts = {
            r["employee_id"]: r["c"]
            for r in conn.execute("SELECT employee_id, COUNT(*) c FROM embeddings GROUP BY employee_id").fetchall()
        }
    out = []
    for r in rows:
        d = dict(r)
        d["embeddings"] = counts.get(r["id"], 0)
        out.append(d)
    return out


def delete_employee(emp_id: str, actor: str | None) -> bool:
    ts = now()
    with connect() as conn:
        cur = conn.execute("UPDATE employees SET deleted_at=?, updated_at=? WHERE id=? AND deleted_at IS NULL", (ts, ts, emp_id))
        if cur.rowcount == 0:
            return False
        # эталоны убираем сразу, иначе удалённый останется кандидатом в 1:N
        removed = conn.execute("DELETE FROM embeddings WHERE employee_id=?", (emp_id,)).rowcount
        # образцы тоже: иначе удалённый человек продолжает формировать FAR/FRR/EER
        # и висит в «по людям», хотя его в базе нет
        samples_removed = conn.execute("DELETE FROM samples WHERE employee_id=?", (emp_id,)).rowcount
        conn.execute(
            "INSERT INTO audit(at, actor, action, target, detail_json) VALUES (?,?,?,?,?)",
            (ts, actor, "employee.delete", emp_id,
             json.dumps({"embeddings_removed": removed, "samples_removed": samples_removed}, ensure_ascii=False)),
        )
    return True


def add_embedding(
    emp_id: str,
    vector: bytes,
    *,
    model_id: str,
    dim: int,
    quality: dict | None,
    photo_sha: str | None,
    source: str = "enroll",
) -> int | None:
    """Возвращает id нового эталона или None, если такой кадр уже есть."""
    with connect() as conn:
        existing = conn.execute(
            "SELECT id FROM embeddings WHERE employee_id=? AND photo_sha=? AND photo_sha IS NOT NULL",
            (emp_id, photo_sha),
        ).fetchone()
        if existing:
            return None
        cur = conn.execute(
            "INSERT INTO embeddings(employee_id, model_id, dim, vector, quality_json, photo_sha, source, created_at) "
            "VALUES (?,?,?,?,?,?,?,?)",
            (emp_id, model_id, dim, vector,
             json.dumps(quality or {}, ensure_ascii=False), photo_sha, source, now()),
        )
        conn.execute("UPDATE employees SET updated_at=?, version=version+1 WHERE id=?", (now(), emp_id))
        return int(cur.lastrowid)


def gallery(model_id: str, exclude_photo_sha: str | None = None) -> tuple[list, list[str]]:
    """Все эталоны модели: (matrix N×D, employee_ids).

    exclude_photo_sha позволяет исключить конкретный кадр — это нужно для честной
    оценки образцов (leave-one-out): иначе образец, уже ставший эталоном, сравнится
    сам с собой и даст score 1.0, завышая метрики.
    """
    import numpy as np
    from core.arcface import from_bytes

    q = (
        "SELECT e.employee_id, e.vector, e.dim, e.photo_sha FROM embeddings e "
        "JOIN employees emp ON emp.id = e.employee_id AND emp.deleted_at IS NULL "
        "WHERE e.model_id=?"
    )
    params: list = [model_id]
    if exclude_photo_sha:
        q += " AND (e.photo_sha IS NULL OR e.photo_sha != ?)"
        params.append(exclude_photo_sha)

    with connect() as conn:
        rows = conn.execute(q, params).fetchall()
    if not rows:
        return np.zeros((0, 0), dtype=np.float32), []
    vecs = [from_bytes(r["vector"], r["dim"]) for r in rows]
    ids = [r["employee_id"] for r in rows]
    return np.stack(vecs, axis=0), ids


def gallery_with_shas(model_id: str) -> tuple[list, object]:
    """Галерея + sha каждого эталона (для leave-one-out в отчёте обучения)."""
    import numpy as np
    from core.arcface import from_bytes

    with connect() as conn:
        rows = conn.execute(
            "SELECT e.employee_id, e.vector, e.dim, e.photo_sha FROM embeddings e "
            "JOIN employees emp ON emp.id = e.employee_id AND emp.deleted_at IS NULL "
            "WHERE e.model_id=? ORDER BY e.id", (model_id,)
        ).fetchall()
    if not rows:
        return [], np.zeros((0, 0), dtype=np.float32)
    meta = [{"employee_id": r["employee_id"], "photo_sha": r["photo_sha"]} for r in rows]
    matrix = np.stack([from_bytes(r["vector"], r["dim"]) for r in rows], axis=0)
    return meta, matrix


def gallery_photo_shas(model_id: str) -> dict[str, str]:
    """employee_id -> набор sha его эталонов (для проверки «образец = эталон»)."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT employee_id, photo_sha FROM embeddings WHERE model_id=? AND photo_sha IS NOT NULL",
            (model_id,),
        ).fetchall()
    out: dict[str, set[str]] = {}
    for r in rows:
        out.setdefault(r["employee_id"], set()).add(r["photo_sha"])
    return {k: sorted(v) for k, v in out.items()}


def references(emp_id: str, model_id: str) -> list:
    from core.arcface import from_bytes

    with connect() as conn:
        rows = conn.execute(
            "SELECT vector, dim FROM embeddings WHERE employee_id=? AND model_id=?", (emp_id, model_id)
        ).fetchall()
    return [from_bytes(r["vector"], r["dim"]) for r in rows]


def employee_names() -> dict[str, str]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, full_name FROM employees WHERE deleted_at IS NULL"
        ).fetchall()
    return {r["id"]: r["full_name"] for r in rows}


def sync_payload(since: str | None) -> dict:
    """Справочник для кэша планшета. Фото/эмбеддинги не отдаём — только метаданные
    и признак, что эталон есть; сами эмбеддинги планшет считает локальной моделью.

    Удалённые сотрудники в синк не попадают: иначе планшет получит «активного»
    человека, которого на сервере уже нет, и будет открывать ему смену офлайн.
    """
    with connect() as conn:
        if since:
            rows = conn.execute(
                "SELECT * FROM employees WHERE updated_at > ? AND deleted_at IS NULL "
                "ORDER BY updated_at", (since,)
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM employees WHERE deleted_at IS NULL ORDER BY updated_at"
            ).fetchall()
        counts = {
            r["employee_id"]: r["c"]
            for r in conn.execute("SELECT employee_id, COUNT(*) c FROM embeddings GROUP BY employee_id").fetchall()
        }
    items = []
    for r in rows:
        d = dict(r)
        d["embeddings"] = counts.get(r["id"], 0)
        d.pop("deleted_at", None)
        items.append(d)
    return {
        "since": since,
        "server_time": now(),
        "count": len(items),
        "employees": items,
        "models": sorted({r["model_id"] for r in rows}) if rows else [],
    }


# ── events ──────────────────────────────────────────────────────────────────


STATUSES = (
    "LOCAL_MATCHED",
    "PENDING_VERIFICATION",
    "VERIFIED",
    "MISMATCH",
    "MANUAL_OVERRIDE",
    "SYNC_ERROR",
    "NO_FACE",
    "AMBIGUOUS",
)


# ── образцы для обучения ────────────────────────────────────────────────────


def add_sample(
    *,
    employee_id: str | None,
    vector: bytes,
    model_id: str,
    dim: int,
    photo_sha: str | None,
    label: str | None,
    source: str = "lab",
    quality: dict | None = None,
    landmarks: dict | None = None,
    image_meta: dict | None = None,
) -> int:
    with connect() as conn:
        cur = conn.execute(
            "INSERT INTO samples(employee_id, model_id, dim, vector, photo_sha, label, source, "
            "quality_json, landmarks_json, image_meta, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (
                employee_id,
                model_id,
                dim,
                vector,
                photo_sha,
                label,
                source,
                json.dumps(quality or {}, ensure_ascii=False),
                json.dumps(landmarks or {}, ensure_ascii=False),
                json.dumps(image_meta or {}, ensure_ascii=False),
                now(),
            ),
        )
        return int(cur.lastrowid)


def list_samples(limit: int = 200, employee_id: str | None = None) -> list[dict]:
    # удалённых сотрудников не показываем: список должен совпадать со счётчиком
    # (иначе оператор видит образец «удалённого» и не может его ни к чему привязать)
    q = (
        "SELECT s.id, s.employee_id, s.model_id, s.label, s.source, s.photo_sha, s.created_at, "
        "s.quality_json, s.image_meta, e.full_name "
        "FROM samples s LEFT JOIN employees e ON e.id = s.employee_id "
        "WHERE (s.employee_id IS NULL OR e.deleted_at IS NULL)"
    )
    params: list = []
    if employee_id:
        q += " AND s.employee_id = ?"
        params.append(employee_id)
    q += " ORDER BY s.id DESC LIMIT ?"
    params.append(limit)

    with connect() as conn:
        rows = conn.execute(q, params).fetchall()

    out = []
    for r in rows:
        d = dict(r)
        try:
            quality = json.loads(d.pop("quality_json") or "{}")
        except (json.JSONDecodeError, TypeError):
            quality = {}
        try:
            meta = json.loads(d.pop("image_meta") or "{}")
        except (json.JSONDecodeError, TypeError):
            meta = {}
        d["quality"] = quality
        d["image"] = meta
        out.append(d)
    return out


def delete_sample(sample_id: int) -> bool:
    with connect() as conn:
        return conn.execute("DELETE FROM samples WHERE id=?", (sample_id,)).rowcount > 0


def sample_gallery(model_id: str) -> tuple[list[dict], object]:
    """Все образцы модели для расчёта метрик: (метаданные, матрица S×D)."""
    import numpy as np
    from core.arcface import from_bytes

    with connect() as conn:
        rows = conn.execute(
            "SELECT s.id, s.employee_id, s.dim, s.vector, s.photo_sha FROM samples s "
            "LEFT JOIN employees e ON e.id = s.employee_id "
            "WHERE s.model_id=? AND (s.employee_id IS NULL OR e.deleted_at IS NULL) ORDER BY s.id",
            (model_id,),
        ).fetchall()

    if not rows:
        return [], np.zeros((0, 0), dtype=np.float32)

    meta = [
        {"id": r["id"], "employee_id": r["employee_id"], "photo_sha": r["photo_sha"]}
        for r in rows
    ]
    matrix = np.stack([from_bytes(r["vector"], r["dim"]) for r in rows], axis=0)
    return meta, matrix


def sample_counts() -> dict:
    with connect() as conn:
        total = conn.execute(
            "SELECT COUNT(*) c FROM samples s LEFT JOIN employees e ON e.id = s.employee_id "
            "WHERE s.employee_id IS NULL OR e.deleted_at IS NULL"
        ).fetchone()["c"]
        labelled = conn.execute(
            "SELECT COUNT(*) c FROM samples s JOIN employees e ON e.id = s.employee_id "
            "WHERE s.employee_id IS NOT NULL AND e.deleted_at IS NULL"
        ).fetchone()["c"]
        unknown = conn.execute("SELECT COUNT(*) c FROM samples WHERE employee_id IS NULL").fetchone()["c"]
    return {"total": total, "genuine": labelled, "impostor": unknown}


def add_event(
    *,
    mode: str,
    status: str,
    employee_id: str | None = None,
    decision: str | None = None,
    local_score: float | None = None,
    server_score: float | None = None,
    margin: float | None = None,
    candidates: list | None = None,
    device_id: str | None = None,
    client_time: str | None = None,
    image_sha: str | None = None,
    actor: str | None = None,
    reason: str | None = None,
    timings: dict | None = None,
    local_uuid: str | None = None,
) -> dict:
    event_id = new_id()
    ts = now()
    with connect() as conn:
        conn.execute(
            "INSERT INTO events(id, local_uuid, employee_id, mode, status, decision, local_score, "
            "server_score, margin, top_candidates, device_id, client_time, server_time, image_sha, actor, "
            "reason, timings_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                event_id,
                local_uuid,
                employee_id,
                mode,
                status,
                decision,
                local_score,
                server_score,
                margin,
                json.dumps(candidates or [], ensure_ascii=False),
                device_id,
                client_time,
                ts,
                image_sha,
                actor,
                reason,
                json.dumps(timings or {}, ensure_ascii=False),
            ),
        )
    return get_event(event_id)  # type: ignore[return-value]


def get_event(event_id: str) -> dict | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM events WHERE id=? OR local_uuid=?", (event_id, event_id)).fetchone()
    return _event_row(row) if row else None


def list_events(limit: int = 50, status: str | None = None) -> list[dict]:
    q = "SELECT * FROM events"
    params: list = []
    if status:
        q += " WHERE status=?"
        params.append(status)
    q += " ORDER BY server_time DESC LIMIT ?"
    params.append(limit)
    with connect() as conn:
        rows = conn.execute(q, params).fetchall()
    return [_event_row(r) for r in rows]


def _event_row(row: sqlite3.Row) -> dict:
    d = dict(row)
    for key in ("top_candidates", "timings_json"):
        try:
            d[key.replace("_json", "")] = json.loads(d[key]) if d[key] else None
        except (json.JSONDecodeError, TypeError):
            d[key.replace("_json", "")] = None
        d.pop(key, None)
    return d


def update_event(event_id: str, **fields) -> dict | None:
    allowed = {
        "status", "server_score", "decision", "employee_id", "reason",
        "review_note", "reviewed_by", "reviewed_at", "margin",
    }
    sets = {k: v for k, v in fields.items() if k in allowed}
    if not sets:
        return get_event(event_id)
    cols = ", ".join(f"{k}=?" for k in sets)
    with connect() as conn:
        conn.execute(f"UPDATE events SET {cols} WHERE id=?", (*sets.values(), event_id))
    return get_event(event_id)


def audit(actor: str | None, action: str, target: str | None = None, detail: dict | None = None) -> None:
    with connect() as conn:
        conn.execute(
            "INSERT INTO audit(at, actor, action, target, detail_json) VALUES (?,?,?,?,?)",
            (now(), actor, action, target, json.dumps(detail or {}, ensure_ascii=False)),
        )


def purge_expired_photos(ttl_days: int) -> int:
    """Удалить просроченные фото, на которые НЕ ссылаются ни эталоны, ни образцы.

    Образцы нужны для разбора «почему не сработало»: если удалить их фото,
    останется ссылка в никуда и посмотреть кадр будет нельзя.
    """
    from datetime import timedelta

    cutoff = (datetime.now(timezone.utc) - timedelta(days=ttl_days)).isoformat(timespec="seconds")
    removed = 0
    with connect() as conn:
        rows = conn.execute(
            "SELECT p.sha256, p.path FROM photos p "
            "LEFT JOIN embeddings e ON e.photo_sha = p.sha256 "
            "LEFT JOIN samples s ON s.photo_sha = p.sha256 "
            "WHERE p.created_at < ? AND e.id IS NULL AND s.id IS NULL", (cutoff,)
        ).fetchall()
        for r in rows:
            p = Path(r["path"])
            try:
                if p.exists():
                    p.unlink()
                conn.execute("DELETE FROM photos WHERE sha256=?", (r["sha256"],))
                removed += 1
            except OSError:
                pass
    return removed


def stats() -> dict:
    with connect() as conn:
        employees = conn.execute("SELECT COUNT(*) c FROM employees WHERE deleted_at IS NULL").fetchone()["c"]
        embeddings = conn.execute("SELECT COUNT(*) c FROM embeddings").fetchone()["c"]
        events = conn.execute("SELECT COUNT(*) c FROM events").fetchone()["c"]
        by_status = {
            r["status"]: r["c"]
            for r in conn.execute("SELECT status, COUNT(*) c FROM events GROUP BY status").fetchall()
        }
        models = [r["model_id"] for r in conn.execute("SELECT DISTINCT model_id FROM embeddings").fetchall()]
    return {
        "employees": employees,
        "embeddings": embeddings,
        "events": events,
        "by_status": by_status,
        "embedding_models": sorted(models),
        "samples": sample_counts(),
    }


def calibration() -> dict:
    """Распределение score по журналу: подсказка, где ставить порог."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT status, server_score, local_score, margin, top_candidates FROM events "
            "WHERE decision IS NOT NULL ORDER BY server_time DESC LIMIT 1000"
        ).fetchall()

    matches = [r["server_score"] for r in rows if r["status"] in ("VERIFIED", "LOCAL_MATCHED") and r["server_score"] is not None]
    misses = [r["server_score"] for r in rows if r["status"] in ("MISMATCH", "NO_FACE") and r["server_score"] is not None]
    margins = [r["margin"] for r in rows if r["margin"] is not None]

    def q(values: list[float], p: float) -> float | None:
        if not values:
            return None
        s = sorted(values)
        idx = min(len(s) - 1, max(0, int(round(p * (len(s) - 1)))))
        return round(float(s[idx]), 4)

    return {
        "sample": {"events": len(rows), "genuine": len(matches), "impostor": len(misses)},
        "genuine": {"p05": q(matches, 0.05), "p50": q(matches, 0.5), "p95": q(matches, 0.95)},
        "impostor": {"p50": q(misses, 0.5), "p95": q(misses, 0.95), "max": max(misses) if misses else None},
        "margin": {"p05": q(margins, 0.05), "p50": q(margins, 0.5)},
        "suggestion": _suggest(matches, misses),
    }


def _suggest(genuine: list[float], impostor: list[float]) -> dict:
    if not genuine or not impostor:
        return {
            "ready": False,
            "note": "Недостаточно данных: нужны и успешные, и неуспешные проверки.",
            "threshold": None,
            "margin": None,
        }
    g_min = min(genuine)
    i_max = max(impostor)
    if g_min <= i_max:
        return {
            "ready": False,
            "note": (
                f"Классы пересекаются: минимум genuine {g_min:.3f} ≤ максимум impostor {i_max:.3f}. "
                "Нужны более качественные кадры или больше эталонов на человека."
            ),
            "threshold": None,
            "margin": None,
        }
    threshold = round((g_min + i_max) / 2, 3)
    return {
        "ready": True,
        "note": f"Разрыв {i_max:.3f}…{g_min:.3f} — порог посередине.",
        "threshold": threshold,
        "margin": 0.06,
    }

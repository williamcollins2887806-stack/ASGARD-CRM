# Handoff: как встроить это ядро в планшет

Адресат — агент, который делает планшетную часть (офлайн-контур, локальный движок, очередь).
Стенд `face-id/` — эталон поведения и контракта, а не код для копирования целиком.

## 1. Что забирать, а что нет

| Забирать | Не забирать |
|---|---|
| `core/` целиком — это и есть ядро | `web/` (стендовая оболочка, у планшета своя) |
| `api/schemas.py` — форматы ответов | `api/main.py` (серверный FastAPI) |
| `SPEC.md` §4–6 — правила режимов и статусов | `deploy/` (стендовый) |
| `tests/test_core.py` — эталон юнит-проверок | SQLite-схему (в продукте PostgreSQL) |

## 1a. Первое, что проверить на планшете: дубли

Enroll на сервере возвращает `409`, если лицо уже записано (`detail.duplicates`).
Локальный контур должен вести себя так же: перед созданием сотрудника сравнить кадр
с локальной галереей и показать «это уже Иванов, добавить кадры?». Иначе появятся
двойники — и 1:N начнёт честно возвращать `AMBIGUOUS` на обоих.

## 2. Контракт ядра

```python
from core import FaceEngine

engine = FaceEngine()                     # тяжёлый: создавать один раз на процесс
res = engine.analyze(bgr_uint8)

res.embedding        # np.float32[512], L2-нормированный, или None
res.quality.ok       # bool
res.quality.reasons  # список текстов для оператора
res.landmarks        # {'size': {...}, 'primary': {'points': {...}, 'oval': {...}}}
res.timings          # {'detect_ms', 'embed_ms', 'total_ms'}
```

**Качество — не декорация.** В приложении проверяйте `res.quality.ok` перед тем,
как открыть смену или записать эталон. Иначе «два лица в кадре» или «лицо 30 px»
тихо попадут в базу, и метрики потом соврут.

`res.landmarks` — нормализованные координаты (0..1) от **размеров исходного кадра**.
При отображении через `object-fit: cover` их нужно пересчитывать, иначе овал уедет
относительно лица. Готовая формула — `web/guide.js` (`redraw`), тест —
`tests/ui_guide_geometry.js`.

Для планшета замените модель на лёгкую (MobileFaceNet) и **держите `model_id`**:

```python
res = engine.identify(img, gallery, employee_ids, threshold, margin)
# {'decision': 'MATCH'|'AMBIGUOUS'|'NO_MATCH'|'NO_FACE', 'top1', 'margin', 'candidates': [...]}

res = engine.verify_against(img, references, threshold)   # 1:1
# {'decision': 'MATCH'|'NO_MATCH'|'NO_FACE', 'score': 0.61}
```

`gallery` — `np.ndarray (N, D)` нормированных эмбеддингов, `employee_ids` — список длиной N.
На 50 человек матричное умножение занимает микросекунды, оптимизировать нечего.

## 3. Формат кэша сотрудников

Сервер отдаёт `GET /employees/sync?since=<updated_at>`:

```json
{
  "since": "2026-11-14T10:00:00+00:00",
  "server_time": "2026-11-14T10:05:00+00:00",
  "count": 2,
  "employees": [
    {
      "id": "uuid",
      "full_name": "Иванов Иван",
      "position": "монтажник",
      "department": "участок 2",
      "tab_number": "1043",
      "status": "active",
      "model_id": "arcface-r50-112",
      "consent_at": "2026-11-14T09:00:00+00:00",
      "version": 3,
      "updated_at": "2026-11-14T09:30:00+00:00",
      "embeddings": 2
    }
  ],
  "models": ["arcface-r50-112"]
}
```

Планшет:
- если `model_id` сотрудника ≠ локальному `model_id` — **не сравнивать**, досчитать локальный
  эмбеддинг из фото (эндпоинт фото в продукте) или пометить сотрудника «нет локального эталона»;
- `version`/`updated_at` — для инкрементального обновления;
- удалённые (`deleted_at`) в кэш не попадают.

## 4. Локальная БД планшета (минимум)

```sql
employees(employee_id PK, full_name, position, department, model_id, version, updated_at)
embeddings(id PK, employee_id, model_id, dim, vector BLOB, created_at)
events(id PK, local_uuid UNIQUE, employee_id, mode, status, local_score, margin,
       client_time, device_id, image_path, image_sha, reason)
outbox(local_uuid PK, payload_json, attempts, next_attempt_at, last_error)
```

- `local_uuid` — генерируется на устройстве (UUIDv4), первичный ключ идемпотентности.
- `outbox` — на диске, не в памяти. Повтор с экспоненциальным backoff.
- Векторы и фото — шифрование (SQLCipher / шифрованный файл).

## 5. Статусы и переходы (обязательно соблюсти)

```
Онлайн, 1:N MATCH          → VERIFIED
Онлайн, 1:N NO_MATCH       → ручной режим → PENDING_VERIFICATION
Онлайн, 1:N AMBIGUOUS      → ручной режим → PENDING_VERIFICATION
Офлайн, локально MATCH     → LOCAL_MATCHED  (смена открыта, ждёт сервер)
Офлайн, локально нет       → ручной режим → PENDING_VERIFICATION
Сервер подтвердил 1:1      → VERIFIED
Сервер не подтвердил       → MISMATCH (+ инцидент, смену не переписывать)
Ответственный открыл вручную вопреки → MANUAL_OVERRIDE (+ комментарий)
Не удалось отправить       → SYNC_ERROR (в outbox до успеха)
```

`MISMATCH` **не закрывает** смену и не «пересчитывает» её задним числом. Он создаёт задачу.

## 6. Синхронизация

`POST /events/sync`:

```json
{
  "events": [
    {
      "local_uuid": "0f0c...",
      "employee_id": "uuid",
      "mode": "manual",
      "status": "PENDING_VERIFICATION",
      "device_id": "tablet-master-1",
      "client_time": "2026-11-14T07:10:00+03:00",
      "local_score": 0.51,
      "margin": 0.12,
      "candidates": [],
      "reason": "нет сети, ручной выбор",
      "actor": "master"
    }
  ]
}
```

Ответ по каждому: `{local_uuid, event_id, status, decision, server_score, duplicate, reason}`.

Правила:
- отправлять батчами до 100;
- при `duplicate: true` — считать событие доставленным, убрать из `outbox`;
- при `status: SYNC_ERROR` — оставить и повторить с backoff;
- при `VERIFIED`/`MISMATCH` — обновить локальный статус и показать оператору.

**Важно про фото.** В стенде планшет отправляет только `image_sha`; полноценная сверка
требует передачи кропа. В продукте добавить `POST /events/sync` c `multipart` или отдельный
`POST /events/{local_uuid}/image` — иначе сервер не сможет подтвердить 1:1.

## 7. Что нужно добавить в API для планшета

| Нужно | Почему |
|---|---|
| Токен устройства (`X-Device-Token`) вместо Basic | безопасность вне теста |
| `POST /events/{local_uuid}/image` | серверная 1:1 офлайн-события |
| `GET /employees/{id}/photo` (зашифрованная передача) | локальные эмбеддинги при разных моделях |
| `GET /thresholds` публично для устройства | одинаковый порог в обоих контурах |

`DELETE /events/{id}` уже есть (с `force=true` для подтверждённых) — используйте его
для удаления после разбора по PDn.

## 8. Чек-лист приёмки встройки

1. Локальная 1:N на 50 сотрудниках: p95 < 500 мс на планшете.
2. `model_id` разных движков **никогда** не сравниваются (проверить тестом).
3. Офлайн: выключить сеть → пройти все 3 сценария (B, C, D) → включить сеть.
4. Очередь переживает перезагрузку устройства (файл на диске).
5. Повторная отправка батча не создаёт дубликаты (проверить `duplicate: true`).
6. `MISMATCH` создаёт задачу разбора и **не** меняет открытую смену.
7. Фото и векторы читаются только с ключом.
8. В журнале есть `device_id`, `client_time`, `server_time`, `image_sha`.
9. Гейты качества блокируют вердикт: плохой кадр не даёт «это он».
10. Планшет **не** присылает `VERIFIED` — сервер такое понижает до `PENDING_VERIFICATION`.
11. Гид по лицу учитывает `object-fit: cover` и не зеркалит тыловую камеру.

## 9. Контакты контракта

- Поведение: `SPEC.md`
- Лицензии: `FACE-LICENSE.md`
- Код ядра: `core/`
- Проверки: `tests/test_core.py` (26 тестов), `tools/e2e_check.py` (50 проверок),
  `tools/bench.py` (тайминги), `tools/calibrate.py` (порог)

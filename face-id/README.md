# Face ID — тестовый стенд биометрии

Изолированный стенд: фото с телефона → запись себя → распознавание 1:N → проверка 1:1 →
журнал с score, отрывом и таймингами. Нужен, чтобы отладить порог на 2–5 людях и передать
ядро в планшет.

## Что внутри

| Путь | Что |
|---|---|
| `core/` | **ядро**: SCRFD-детектор + ArcFace-эмбеддинги + качество + решение |
| `api/` | FastAPI: enroll, identify, verify, events/sync, пороги, калибровка |
| `web/` | тестовая оболочка (телефон-first, токены утверждённого ASGARD-дизайна) |
| `tools/` | модели, бенч, калибровка, e2e, smoke |
| `tests/` | юнит-тесты ядра, UI-smoke |
| `deploy/` | systemd, nginx-блок, установка, заливка |
| `SPEC.md` | поведение системы (режимы, статусы, офлайн-очередь) |
| `HANDOFF.md` | как встроить ядро в планшет |
| `OPENAPI.yaml` | контракт API |
| `FACE-LICENSE.md` | лицензии моделей, решение до прода |

## Локальный запуск

```bash
cd face-id
python -m venv .venv
.venv/Scripts/python -m pip install -r requirements.txt   # Windows
# .venv/bin/python -m pip install -r requirements.txt     # Linux/macOS

.venv/Scripts/python tools/fetch_models.py               # ~275 МБ, один раз

# ключ шифрования фото (в проде генерируется install.sh)
python -c "import os;print(os.urandom(32).hex())"        # скопировать в FACE_MASTER_KEY

# Windows PowerShell
$env:FACE_MASTER_KEY="<hex>"
.venv/Scripts/python -m uvicorn api.main:app --host 127.0.0.1 --port 3301

# открыть
# http://127.0.0.1:3301/app/
```

## Проверки

```bash
.venv/Scripts/python tests/test_core.py          # 26 юнит-тестов ядра
.venv/Scripts/python tools/e2e_check.py          # 50 проверок на живом API
.venv/Scripts/python tools/bench.py --json tests/reports/face-bench-local.json
.venv/Scripts/python tools/calibrate.py          # распределения и подсказка порога
node tests/ui_smoke.js                           # UI в мобильном viewport (playwright)
node tests/ui_guide_live.js                      # живой гид по лицу на камере
node tests/ui_guide_geometry.js                  # геометрия гида при object-fit: cover
```

Прод-проверки (с паролем стенда):

```bash
.venv/Scripts/python tools/e2e_check.py \
  --base https://asgard-crm.ru/face/api/v1 --user asgard --password '<пароль>'
tools/check_calibration_poison.py    # ложные MISMATCH с score ≥ 0.42 (должно быть 0)
tools/fix_historic_status.py --apply # починить исторические записи после смены семантики
```

## Прод

```bash
# из корня репозитория
face-id/.venv/Scripts/python face-id/deploy/deploy_face.py
```

Скрипт пакует код, заливает в `/opt/asgard-face` и запускает `deploy/install.sh`:
снапшот nginx, venv, модели, ключ, systemd-юнит, basic auth, include в nginx.

**Важно про nginx на проде:** `sites-enabled/asgard-crm` — самостоятельный файл, не симлинк
на `sites-available`. Правку вставляет `deploy/patch_nginx.py`: он находит действующий
конфиг через `nginx -T` и вставляет блок перед последним `location / {`.

Стенд открывается на `https://asgard-crm.ru/face/` (Basic auth; пароль задаётся
`deploy/post_install.sh <пароль>` — логин `asgard`).

### Проверки на проде

```bash
# API
face-id/.venv/Scripts/python face-id/tools/e2e_check.py \
  --base https://asgard-crm.ru/face/api/v1 --user asgard --password '<пароль>'

# UI в мобильном viewport
FACE_URL=https://asgard-crm.ru/face/ FACE_USER=asgard FACE_PASS='<пароль>' \
  node face-id/tests/ui_smoke.js

# бенч на сервере
ssh root@92.242.61.184 'cd /opt/asgard-face && set -a && . /etc/asgard-crm/face.env && set +a && \
  FACE_DB_PATH=/var/lib/asgard-face/face.sqlite .venv/bin/python tools/bench.py'

# сброс тестовых сотрудников
ssh root@92.242.61.184 'cd /opt/asgard-face && set -a && . /etc/asgard-crm/face.env && set +a && \
  FACE_DB_PATH=/var/lib/asgard-face/face.sqlite .venv/bin/python tools/reset_test_data.py --yes'
```

Факт на 15.11.2026: p50 полного прохода на проде **295 мс**, e2e **50/50**, UI 15/15.

## Что меняется на проде

| Добавляется | CRM не трогается |
|---|---|
| `/opt/asgard-face` (код, venv, модели) | `src/`, `public/`, миграции |
| `/var/lib/asgard-face` (SQLite, фото) | БД `asgard_crm` |
| `/etc/asgard-crm/face.env` (ключ) | оболочка `index.html`, `sw.js` |
| `/etc/systemd/system/asgard-face.service` | сервис `asgard-crm` |
| блок `^~ /face/` в nginx + htpasswd | остальные локации nginx |

Откат: вернуть снапшот nginx из `/root/snapshots/`, `systemctl disable --now asgard-face`.

## Границы

- Это **тестовый** стенд: basic auth, SQLite, модели с некоммерческой лицензией.
  Что и как менять для прода — `FACE-LICENSE.md` и `SPEC.md` §11.
- Ядро (`core/`) — то, что переносится в планшет. См. `HANDOFF.md`.

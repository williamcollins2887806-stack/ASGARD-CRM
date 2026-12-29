#!/usr/bin/env bash
# Установка тестового стенда Face ID на прод (asgard-crm.ru/face/).
# Идемпотентно: можно запускать повторно.
#
#   ssh root@92.242.61.184 'bash -s' < deploy/install.sh
#
# Перед запуском код стенда уже должен лежать в /opt/asgard-face
# (его заливает deploy/deploy_face.py с локальной машины).

set -euo pipefail

APP=/opt/asgard-face
DATA=/var/lib/asgard-face
ENVF=/etc/asgard-crm/face.env
HTPASS=/etc/nginx/face-test.htpasswd
NGX=/etc/nginx/sites-available/asgard-crm
STAMP=$(date +%Y%m%d-%H%M%S)
SNAPDIR=/root/snapshots

log() { printf '\n=== %s\n' "$*"; }

[[ $EUID -eq 0 ]] || { echo "нужен root"; exit 1; }

log "1/9 снапшот nginx"
mkdir -p "$SNAPDIR"
cp -a "$NGX" "$SNAPDIR/nginx-asgard-crm-pre-face-$STAMP.conf"
echo "  → $SNAPDIR/nginx-asgard-crm-pre-face-$STAMP.conf"

log "2/9 каталоги и права"
install -d -o www-data -g www-data -m 0750 "$APP" "$APP/models" "$APP/web"
# D-587: asgard-crm работает под ubuntu и запускает .venv/bin/python для
# вырезания фона портрета. Без ACL на /opt/asgard-face (0750 www-data) spawn
# падает EACCES и портрет сотрудника не готовится. Даём только обход/чтение.
if command -v setfacl >/dev/null 2>&1; then
  setfacl -m u:ubuntu:r-x "$APP"
fi
install -d -o www-data -g www-data -m 0700 "$DATA" "$DATA/photos"
install -d -m 0750 /etc/asgard-crm

log "3/9 окружение (ключ шифрования)"
if [[ ! -f "$ENVF" ]]; then
  KEY=$(python3 -c 'import os;print(os.urandom(32).hex())')
  cat > "$ENVF" <<EOF
# ASGARD Face test bench
FACE_MASTER_KEY=$KEY
FACE_DEFAULT_ACTOR=test-bench
FACE_CORS_ORIGINS=https://asgard-crm.ru
EOF
  echo "  создан $ENVF (ключ сгенерирован)"
else
  echo "  $ENVF уже есть — не трогаем (иначе старые фото не расшифруются)"
fi
chown root:www-data "$ENVF"
chmod 0640 "$ENVF"

log "4/9 python venv + зависимости"
if [[ ! -x "$APP/.venv/bin/python" ]]; then
  python3 -m venv "$APP/.venv"
fi
"$APP/.venv/bin/python" -m pip install --quiet --upgrade pip
"$APP/.venv/bin/python" -m pip install --quiet -r "$APP/requirements.txt"
"$APP/.venv/bin/python" -c 'import onnxruntime, cv2, fastapi; print("  onnxruntime", onnxruntime.__version__, "cv2", cv2.__version__)'

log "5/9 модели"
if [[ -f "$APP/models/det_10g.onnx" && -f "$APP/models/w600k_r50.onnx" ]]; then
  echo "  модели на месте"
else
  ( cd "$APP" && "$APP/.venv/bin/python" tools/fetch_models.py )
fi
chown -R www-data:www-data "$APP/models"
chmod -R 0750 "$APP/models"

log "6/9 systemd"
install -m 0644 "$APP/deploy/asgard-face.service" /etc/systemd/system/asgard-face.service
systemctl daemon-reload
systemctl enable asgard-face.service >/dev/null 2>&1 || true
systemctl restart asgard-face.service
sleep 4
systemctl is-active --quiet asgard-face.service && echo "  сервис активен" || {
  echo "  СЕРВИС НЕ ПОДНЯЛСЯ"; journalctl -u asgard-face -n 40 --no-pager; exit 1;
}

log "7/9 basic auth"
if [[ ! -f "$HTPASS" ]]; then
  PASS=$(python3 - <<'PY'
import secrets, string
alpha = string.ascii_letters + string.digits
print(''.join(secrets.choice(alpha) for _ in range(14)))
PY
)
  HASH=$(openssl passwd -apr1 "$PASS")
  printf 'asgard:%s\n' "$HASH" > "$HTPASS"
  chmod 0640 "$HTPASS"
  chown root:www-data "$HTPASS"
  echo "  ЛОГИН: asgard"
  echo "  ПАРОЛЬ: $PASS"
  echo "  (сохранён только хешем в $HTPASS — запишите пароль)"
else
  echo "  $HTPASS уже есть — пароль не меняем"
fi

log "8/9 nginx include"
if grep -q 'location ^~ /face/api/' "$NGX"; then
  echo "  блок /face/ уже в конфиге"
else
  # вставляем перед финальным location / { } (последнее закрытие server)
  python3 - "$NGX" "$APP/deploy/face.conf.nginx" <<'PY'
import sys
cfg_path, inc_path = sys.argv[1], sys.argv[2]
cfg = open(cfg_path, encoding='utf-8').read()
inc = open(inc_path, encoding='utf-8').read()
marker = "    location / {\n        try_files $uri $uri/ /index.html;\n    }"
if marker not in cfg:
    raise SystemExit("не нашёл location / для вставки — правь вручную")
cfg = cfg.replace(marker, inc.rstrip() + "\n\n" + marker, 1)
open(cfg_path, 'w', encoding='utf-8').write(cfg)
print("  вставлен блок /face/")
PY
fi

nginx -t
systemctl reload nginx
echo "  nginx перезагружен"

log "9/9 проверки"
echo -n "  локально API:     "; curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3301/health
echo -n "  HTTPS без пароля: "; curl -s -o /dev/null -w '%{http_code} (ожидаем 401)\n' --max-time 10 -k https://asgard-crm.ru/face/api/v1/health
echo -n "  HTTPS оболочка:   "; curl -s -o /dev/null -w '%{http_code} (ожидаем 401)\n' --max-time 10 -k https://asgard-crm.ru/face/

echo
echo "Готово. Открой https://asgard-crm.ru/face/ и введи логин asgard + пароль из шага 7."
echo "Если пароль потерян: пересоздай $HTPASS (openssl passwd -apr1)."

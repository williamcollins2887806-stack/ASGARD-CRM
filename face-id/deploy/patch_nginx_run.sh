#!/usr/bin/env bash
# Вставка блока /face/ в действующий nginx и перезагрузка конфига.
set -euo pipefail

STAMP=$(date +%Y%m%d-%H%M%S)
SNAP=/root/snapshots/nginx-enabled-asgard-crm-pre-face-$STAMP.conf
mkdir -p /root/snapshots
cp -a /etc/nginx/sites-enabled/asgard-crm "$SNAP"
echo "снапшот: $SNAP"

python3 /opt/asgard-face/deploy/patch_nginx.py /opt/asgard-face/deploy/face.conf.nginx
systemctl reload nginx
echo "nginx перезагружен"

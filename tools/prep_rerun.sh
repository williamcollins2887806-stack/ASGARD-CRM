#!/usr/bin/env bash
set -uo pipefail
cd /var/www/asgard-crm
echo "=== ai_config / provider / model (значения — это конфиг, не секреты):"
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F'|' -t -c \
  "SELECT key, value_json::text FROM settings WHERE key IN ('ai_config','ai_provider','ai_model','ai_max_tokens') ORDER BY key;"
echo "=== есть ли ключ в ai_config (маскированно):"
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -t -c \
  "SELECT CASE WHEN value_json::text ~* '(sk-|key)' THEN 'в конфиге есть поле с ключом' ELSE 'ключа в конфиге нет' END
     FROM settings WHERE key='ai_config';"

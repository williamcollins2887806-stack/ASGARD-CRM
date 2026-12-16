#!/usr/bin/env bash
set -uo pipefail
cd /var/www/asgard-crm
cp /tmp/PROMPT-dv-v1.md templates/prompts/PROMPT-dv-v1.md || exit 1
echo "tubes в промпте:       $(grep -c 'tubes' templates/prompts/PROMPT-dv-v1.md)"
echo "clean_count в промпте: $(grep -c 'clean_count' templates/prompts/PROMPT-dv-v1.md)"
echo "length_m в промпте:    $(grep -c 'length_m' templates/prompts/PROMPT-dv-v1.md)"
echo "--- снимок перед прогоном:"
DB_PASSWORD=123456789 node tools/card_snapshot.js --tender=2138 --label=before-normfix

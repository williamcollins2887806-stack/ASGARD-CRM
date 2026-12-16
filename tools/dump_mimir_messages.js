'use strict';
/**
 * dump_mimir_messages.js — выгрузить реплики РП из Мимира для словаря.
 *
 * ── Почему отдельный файл ────────────────────────────────────────────────
 * Словарь T9 должен расти вместе с языком РП: появились новые объекты,
 * новые термины — подсказки должны их знать. Этот скрипт снимает тексты
 * `mimir_messages` (только роль user) в файл, а `build_ru_words.py`
 * пересобирает из них `ruWords.js`.
 *
 * ── Кодировка ────────────────────────────────────────────────────────────
 * `psql` на сервере отдаёт UTF-8, но канал ssh на Windows иногда декодирует
 * поток как cp1251 и получается «РјРѕР¶РЅРѕ». Поэтому читаем байты и
 * проверяем, читается ли кириллица; при двойной перекодировке разворачиваем.
 *
 * Usage: node tools/dump_mimir_messages.js
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const KEY = path.join(os.homedir(), '.ssh', 'asgard_crm_deploy');
const HOST = 'root@92.242.61.184';
const OUT = path.join(__dirname, '..', 'tests', 'reports', '_mimir-user-msgs.txt');

const sql = "SELECT replace(replace(content, E'\\\\n', ' '), E'\\\\r', ' ') "
  + 'FROM mimir_messages '
  + "WHERE role='user' AND length(content) BETWEEN 2 AND 4000 "
  + 'ORDER BY id DESC LIMIT 20000';
const remote = 'cd /var/www/asgard-crm && PGPASSWORD=123456789 '
  + `psql -U asgard -d asgard_crm -At -c ${JSON.stringify(sql)}`;

let raw;
try {
  raw = execFileSync('ssh', ['-i', KEY, '-o', 'StrictHostKeyChecking=no', HOST, remote], {
    encoding: 'buffer', timeout: 300000, maxBuffer: 64 * 1024 * 1024
  });
} catch (e) {
  console.log('FAIL ssh/psql: ' + String(e.message).slice(0, 200));
  process.exit(1);
}

let text = raw.toString('utf8');
// Признак «двойной» кодировки: русские буквы выглядят как «РјРѕ».
if (!/[а-яё]/i.test(text) || /[РС][\u0400-\u04FF]/.test(text)) {
  const asLatin = raw.toString('latin1');
  const reversed = Buffer.from(asLatin, 'latin1').toString('utf8');
  if (/[а-яё]/i.test(reversed) && !/[РС][\u0400-\u04FF]/.test(reversed)) {
    text = reversed;
  }
}

const lines = text.split('\n').filter(Boolean);
if (!lines.length) {
  console.log('FAIL: пустая выгрузка');
  process.exit(1);
}
fs.writeFileSync(OUT, text, 'utf8');
console.log('строк: ' + lines.length + ' -> ' + OUT);

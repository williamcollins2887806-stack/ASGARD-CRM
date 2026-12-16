'use strict';
/**
 * fetch_ru_words.js — скачать общий частотный словарь русского.
 *
 * Источник: FrequencyWords (hermitdave), `ru_50k` — 50 тыс. слов с частотами
 * из субтитров. Лицензия CC-BY-SA, атрибуция — в шапке сгенерированного
 * `ruWords.js`.
 *
 * Зачем: T9 без словаря имитирует подсказки. Общий словарь даёт покрытие
 * обычных слов с первого дня, переписка РП (см. build_ru_words.py) добавляет
 * отраслевые — «тендер», «просчёт», «МТР».
 *
 * Usage: node tools/fetch_ru_words.js
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const URL = 'https://raw.githubusercontent.com/hermitdave/FrequencyWords/'
  + 'master/content/2018/ru/ru_50k.txt';
const OUT = path.join(__dirname, '_ru_50k.txt');

function download(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 60000 }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error('HTTP ' + res.statusCode));
        res.resume();
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('timeout', () => { req.destroy(new Error('таймаут')); });
    req.on('error', reject);
  });
}

(async () => {
  let text;
  try {
    text = await download(URL);
  } catch (e) {
    console.log('FAIL скачивание: ' + (e && e.message));
    if (fs.existsSync(OUT)) {
      console.log('использую ранее скачанный ' + path.basename(OUT));
      process.exit(0);
    }
    process.exit(1);
  }
  const lines = text.split('\n').filter(Boolean);
  if (lines.length < 1000) {
    console.log('FAIL: подозрительно мало строк — ' + lines.length);
    process.exit(1);
  }
  // Проверка, что это русский словарь, а не английский по ошибке.
  const cyr = lines.slice(0, 200).filter((l) => /[а-яё]/i.test(l)).length;
  if (cyr < 150) {
    console.log('FAIL: в источнике нет кириллицы');
    process.exit(1);
  }
  fs.writeFileSync(OUT, text, 'utf8');
  console.log('скачано слов: ' + lines.length + ' -> ' + OUT);
})();

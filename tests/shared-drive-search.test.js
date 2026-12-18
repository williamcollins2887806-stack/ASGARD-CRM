#!/usr/bin/env node
'use strict';
/**
 * Unit: поиск по общей папке — OCR OR с рангом и fallback по имени.
 * Запуск: node tests/shared-drive-search.test.js
 */
const assert = require('assert');
const path = require('path');

const ops = require(path.join(__dirname, '..', 'src', 'services', 'shared-drive-ops'));

let pass = 0;
let fail = 0;
const bad = [];
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log('PASS ' + name);
  } catch (e) {
    fail += 1;
    bad.push(name + ' — ' + e.message);
    console.log('FAIL ' + name + ' — ' + e.message);
  }
}

function makeDb({ indexRows = [], ocrRows = [] } = {}) {
  return {
    async query(sql, params) {
      const s = String(sql);
      if (/FROM shared_drive_ocr/i.test(s)) return { rows: ocrRows };
      if (/FROM shared_drive_index/i.test(s)) {
        // AND-ветка: все слова в rel_path/name — имитируем пустоту, если
        // в мок-данных нет полного совпадения.
        if (/ORDER BY\s+CASE WHEN lower\(name\)/i.test(s)) return { rows: indexRows };
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
}

(async () => {
  console.log('=== shared-drive-search ===\n');

  await check('OCR-поиск: OR по словам, а не AND', async () => {
    const db = makeDb({
      ocrRows: [
        {
          rel_path: 'ObshayaAsgard/СКАНЫ/ПРОЧЕЕ - Перечень имущества и оборудования.jpg',
          ocr_text: 'Камаз АКН 2017 собственность 1 (A210XE174), 10м3 для перевозки отходов',
          score: 1,
        },
      ],
    });
    const out = await ops.search(db, { query: 'каналоочистительная машина', limit: 10 });
    assert.ok(/Перечень имущества/.test(out), 'документ с OCR не найден: ' + out.slice(0, 300));
    assert.ok(/совпало слов/.test(out), 'нет ранга совпадений');
  });

  await check('имя-поиск: AND пуст → OR fallback', async () => {
    const db = makeDb({
      indexRows: [
        { rel_path: 'ObshayaAsgard/СКАНЫ/ПРОЧЕЕ - Перечень оборудования и техники.jpg', name: 'Перечень оборудования и техники.jpg', is_dir: false, size_bytes: 1000, mtime: null, ext: '.jpg', score: 1 },
      ],
    });
    const out = await ops.search(db, { query: 'каналоочистительная машина', limit: 10 });
    assert.ok(/Перечень оборудования/.test(out), 'fallback не вернул кандидата');
  });

  await check('пустой результат — подсказка про синонимы', async () => {
    const db = makeDb({});
    const out = await ops.search(db, { query: 'несуществующий-агрегат', limit: 10 });
    assert.ok(/синоним|илосос|перечень|ПТС/i.test(out), 'нет подсказки: ' + out.slice(0, 200));
  });

  await check('короткий запрос — отказ', async () => {
    const out = await ops.search(makeDb({}), { query: 'а' });
    assert.ok(/короче 2/.test(out));
  });

  console.log('\nИТОГ: ' + pass + ' PASS, ' + fail + ' FAIL');
  if (fail) {
    bad.forEach((b) => console.log('  · ' + b));
    process.exit(1);
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

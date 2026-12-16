'use strict';
/**
 * Гейт: analysis UI/пути не тащат ₽ / price_range / finance inputs.
 * Смотрим исходники модалки (без браузера).
 */

const fs = require('fs');
const path = require('path');

const modalPath = path.join(__dirname, '..', 'public', 'assets', 'js', 'rp_review_modal.js');
const src = fs.readFileSync(modalPath, 'utf8');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

check('upload сметы gated mode===calc', () => {
  ok(/mode === 'calc'[\s\S]{0,120}Прикрепить смету/.test(src)
    || /Прикрепить смету[\s\S]{0,80}mode === 'calc'/.test(src)
    || /mode === 'calc' \|\| estimateFile/.test(src),
  'смету можно грузить только в calc');
  // Upload drop для сметы не в analysis-only ветке без gate.
  const uploadIdx = src.indexOf("Прикрепить смету / файл");
  ok(uploadIdx > 0, 'есть upload сметы');
  const before = src.slice(Math.max(0, uploadIdx - 400), uploadIdx);
  ok(/mode === 'calc'/.test(before), 'перед upload сметы есть gate calc');
});

check('analysis не сохраняет price_range_*', () => {
  ok(/Анализ не сохраняет price_range/.test(src)
    || /не сохраняет price_range_\*/.test(src),
  'комментарий-гейт на save');
  // Нет присвоения reportJson.price_range_min в analysis ветке save.
  const saveChunk = src.includes('reportJson.price_range_min =')
    ? src.slice(src.indexOf('reportJson.price_range_min =') - 200,
      src.indexOf('reportJson.price_range_min =') + 80)
    : '';
  if (saveChunk) {
    ok(/mode === 'calc'/.test(saveChunk), 'если есть save price_range — только calc');
  }
});

check('секция Финансы только в calc', () => {
  const fin = src.indexOf("section('finance'");
  ok(fin > 0, 'секция finance есть');
  // finance внутри блока mode calc (рядом с mode === 'calc' раньше по файлу в той же ветке).
  const around = src.slice(Math.max(0, fin - 2500), fin);
  ok(/mode === 'calc'/.test(around), 'finance после ветки calc');
});

check('analysisOnly техплан без asgard_smeta', () => {
  ok(/analysisOnly[\s\S]{0,120}asgard_smeta/.test(src)
    || /analysisOnly \? \{\} : \(\(rj && rj\.asgard_smeta\)/.test(src),
  'на анализе smeta не подмешивается');
});

console.log(`\nanalysis-no-money: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);

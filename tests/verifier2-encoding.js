'use strict';
/**
 * Проверка кодировки правленых файлов: валидный UTF-8, 0 U+FFFD, 0 mojibake.
 *
 * Признак mojibake — символы псевдографики (диапазон U+2550–U+257F) ВПЛОТНУЮ
 * к кириллице (U+0400–U+04FF), а также артефакты двойной перекодировки —
 * «т», за которым идёт заглавная «А» и ещё одна заглавная буква.
 *
 * ВАЖНО (01.12.2026): в этом комментарии нельзя писать сами символы вплотную
 * к русским буквам — иначе проверка `shell_guard.py` справедливо считает
 * испорченным ЭТОТ файл и блокирует деплой. Поэтому диапазоны описаны кодами.
 */
const fs = require('fs');
const path = require('path');

const FILES = [
  'public/assets/js/rp_review_modal.js',
  'public/assets/js/rp_calc_modal.js',
  'public/assets/js/mimir_stages_ui.js',
  'public/assets/css/rp-review-modal.css',
  'src/routes/pm-duty.js',
  'src/services/mimir-tender-stages.js',
  'public/index.html',
  'public/sw.js',
  'public/h/index.html',
  'public/h/sw.js',
  'tests/ui-visit-inline-edit.test.js'
];

let bad = 0;
FILES.forEach((rel) => {
  const p = path.join(__dirname, '..', rel);
  if (!fs.existsSync(p)) { console.log('MISS ' + rel); bad += 1; return; }
  const buf = fs.readFileSync(p);
  // Строгая проверка: декодируем и сверяем обратно — ловит битый UTF-8.
  const text = buf.toString('utf8');
  const roundTrip = Buffer.from(text, 'utf8').equals(buf);
  const fffd = (text.match(/\uFFFD/g) || []).length;
  const adj = (text.match(/[\u2550-\u257F][\u0400-\u04FF]|[\u0400-\u04FF][\u2550-\u257F]/g) || []);
  // Артефакты двойной перекодировки записаны через \u-коды, чтобы этот файл
  // не ловил сам себя (см. комментарий в шапке).
  const art = (text.match(/\u0442\u0410\u0424|\u0442\u0410\u0423|\u0442\u0410\u042C|\u0442\u0410\u042D|\u0442\u0410[0-9A-F]/g) || []);
  const bom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
  const state = (roundTrip && !fffd && !adj.length && !art.length) ? 'OK  ' : 'BAD ';
  if (state === 'BAD ') bad += 1;
  console.log(state + rel
    + ' | utf8=' + roundTrip
    + ' fffd=' + fffd
    + ' mojibakeAdj=' + adj.length + (adj.length ? ' ' + JSON.stringify(adj.slice(0, 4)) : '')
    + ' artifacts=' + art.length + (art.length ? ' ' + JSON.stringify(art.slice(0, 4)) : '')
    + ' bom=' + bom
    + ' bytes=' + buf.length);
});

console.log('\n' + (bad ? 'FAIL' : 'OK') + ': файлов с дефектом кодировки: ' + bad + ' из ' + FILES.length);
process.exitCode = bad ? 1 : 0;

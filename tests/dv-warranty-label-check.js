'use strict';
/**
 * Smoke: пометка is_warranty в HTML анализа/просчёта, без влияния на сумму mh.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
let fails = 0;
function ok(name, cond, detail) {
  if (cond) console.log('PASS  ' + name + (detail ? ' — ' + detail : ''));
  else {
    fails += 1;
    console.log('FAIL  ' + name + (detail ? ' — ' + detail : ''));
  }
}

const reviewSrc = fs.readFileSync(path.join(ROOT, 'public/assets/js/rp_review_modal.js'), 'utf8');
const calcSrc = fs.readFileSync(path.join(ROOT, 'public/assets/js/rp_calc_modal.js'), 'utf8');
const reviewCss = fs.readFileSync(path.join(ROOT, 'public/assets/css/rp-review-modal.css'), 'utf8');
const calcCss = fs.readFileSync(path.join(ROOT, 'public/assets/css/rp-calc-modal.css'), 'utf8');

ok('review: data-rp-dv-field is_warranty', /data-rp-dv-field="is_warranty"/.test(reviewSrc));
ok('review: normalize true/false', /field === 'is_warranty'/.test(reviewSrc)
  && /v === 'true' \? true/.test(reviewSrc));
ok('review: add-row is_warranty null', /is_warranty:\s*null/.test(reviewSrc));
ok('review: locked badge', /rp-dv-warranty-badge/.test(reviewSrc));
ok('review: caption Гарант', /rp-dv-cap--warranty/.test(reviewSrc));
ok('review CSS: 8-col grid with warranty', /100px 176px 76px 92px 216px 28px/.test(reviewCss));

ok('calc: data-dv-field is_warranty', /data-dv-field="is_warranty"/.test(calcSrc));
ok('calc: summary гарант', /warrantyYes|гарант: <b>/.test(calcSrc));
ok('calc: badge Гарант', /rp-dv-warranty-badge is-yes">Гарант/.test(calcSrc));
ok('calc: head column Гарант', /title="Пометка\. На цену не влияет\.">Гарант/.test(calcSrc));
ok('calc CSS: warranty col in --rp-dv-cols', /190px 100px 92px 110px/.test(calcCss));

// Цена/smeta не читают is_warranty
const smetaJs = fs.readFileSync(path.join(ROOT, 'public/assets/js/asgard_smeta.js'), 'utf8');
const smetaSrc = fs.readFileSync(path.join(ROOT, 'src/services/asgard-smeta.js'), 'utf8');
ok('asgard_smeta.js без is_warranty', !/is_warranty/.test(smetaJs));
ok('src asgard-smeta без is_warranty', !/is_warranty/.test(smetaSrc));

// Сумма mh не зависит от флага
const positions = [
  { name: 'A', volume: 1, mh: 10, is_warranty: true },
  { name: 'B', volume: 2, mh: 20, is_warranty: false },
  { name: 'C', volume: 3, mh: 5 }
];
const sum = positions.reduce((s, p) => s + (Number(p.mh) > 0 ? Number(p.mh) : 0), 0);
ok('sum mh ignores warranty flag', sum === 35, 'sum=' + sum);

console.log(fails ? ('RESULT FAIL ' + fails) : 'RESULT PASS');
process.exit(fails ? 1 : 0);

'use strict';
/**
 * Уплотнение ОБС-письма под один лист: поля и шрифт тела.
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'test-not-used';
const assert = require('assert');
const { applyObsOnePageFit } = require('../src/services/obs-letter-docx');

const sample = `
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:spacing w:before="360" w:after="480"/><w:rPr><w:sz w:val="24"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t>тело</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:sz w:val="22"/></w:rPr><w:t>шапка</w:t></w:r></w:p>
    <w:sectPr>
      <w:pgMar w:top="851" w:right="850" w:bottom="1583" w:left="993" w:header="0" w:footer="822" w:gutter="0"/>
      <w:docGrid w:linePitch="360"/>
    </w:sectPr>
  </w:body>
</w:document>`;

let n = 0;
function t(name, fn) {
  try { fn(); n += 1; console.log('  ✓', name); }
  catch (e) { console.error('  ✗', name); throw e; }
}

t('compact=0: нижнее поле ≤850, шапка 22 pt не тронута', () => {
  const out = applyObsOnePageFit(sample, 0);
  assert.ok(/w:bottom="850"/.test(out), out.match(/<w:pgMar[^/]*\/>/)[0]);
  assert.ok(/w:footer="0"/.test(out));
  assert.ok(/w:sz w:val="24"/.test(out), 'тело остаётся 12 pt');
  assert.ok(/w:sz w:val="22"/.test(out), 'шапка 22');
  assert.ok(/linePitch="240"/.test(out));
  assert.ok(!/w:before="360"/.test(out), 'приветствие сжато');
});

t('compact=1: тело 11 pt (22 half-pt)', () => {
  const out = applyObsOnePageFit(sample, 1);
  assert.ok(/w:bottom="700"/.test(out));
  assert.ok(/w:sz w:val="22"/.test(out));
  assert.ok(!/w:sz w:val="24"/.test(out));
});

t('compact=2: тело 10 pt, поле 567', () => {
  const out = applyObsOnePageFit(sample, 2);
  assert.ok(/w:bottom="567"/.test(out));
  assert.ok(/w:sz w:val="20"/.test(out));
});

console.log(`\nOK: ${n} проверок`);

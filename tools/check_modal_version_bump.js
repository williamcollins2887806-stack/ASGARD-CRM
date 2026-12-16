// Сверка: какая версия ?v= была у файлов модалки в коммите .last-verified.
const { execSync } = require('child_process');

const REF = require('fs').readFileSync('tests/reports/.last-verified', 'utf8').trim();
const old = execSync(`git show ${REF}:public/index.html`, { maxBuffer: 5 * 1024 * 1024 }).toString('utf8');
const cur = require('fs').readFileSync('public/index.html', 'utf8');

console.log('base_ref (.last-verified):', REF.slice(0, 12));

for (const f of ['closing-request-modal.css', 'closing-request-modal.js']) {
  const pick = (html) => {
    const m = html.match(new RegExp('[^"]*' + f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\?v=([0-9.]+)'));
    return m ? m[1] : '(нет)';
  };
  const a = pick(old), b = pick(cur);
  console.log(`  ${f}: было v=${a} → стало v=${b} ${a !== b ? 'OK (поднято)' : '<< НЕ ПОДНЯТО'}`);
}

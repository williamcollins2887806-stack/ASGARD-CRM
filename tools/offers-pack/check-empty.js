'use strict';
const fs = require('fs');
const path = require('path');
let left = 0;
for (const d of ['content', 'lib']) {
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.js'))) {
    const p = path.join(d, f);
    const lines = fs.readFileSync(p, 'utf8').split(/\n/);
    lines.forEach((l, i) => {
      if (!l.includes('[]')) return;
      if (/children:\s*\[\]|return\s*\[\]|extra = \[\]|config = \[\]|\[ \]/.test(l)) return;
      if (/\[\w/.test(l) && !/\[\]/.test(l.replace(/\[[A-ZА-Я0-9_]+\]/gi, ''))) return;
      // still has bare []
      if (/\[\]/.test(l)) {
        console.log(`${p}:${i + 1} ${l.trim().slice(0, 120)}`);
        left += 1;
      }
    });
  }
}
console.log('LEFT', left);

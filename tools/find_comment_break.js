'use strict';
// Где баланс комментариев уходит в минус — чтобы найти лишний `*/`.
const fs = require('fs');
const file = process.argv[2];
const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
let depth = 0;
lines.forEach((l, idx) => {
  const before = depth;
  for (let i = 0; i < l.length - 1; i++) {
    if (l[i] === '/' && l[i + 1] === '*') { depth++; i++; }
    else if (l[i] === '*' && l[i + 1] === '/') { depth--; i++; }
  }
  if (depth < 0 && before >= 0) {
    console.log(`линия ${idx + 1}: баланс стал ${depth} → ${l.trim().slice(0, 100)}`);
  }
});
console.log('итог:', depth);

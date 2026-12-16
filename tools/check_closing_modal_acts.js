// Сверка data-act в разметке с ключами объекта actions.
// Ловит опечатки вида data-act="focus-email" при ключе focusEmail.
const fs = require('fs');

const s = fs.readFileSync('public/assets/js/closing-request-modal.js', 'utf8');

const inHtml = new Set([...s.matchAll(/data-act="([^"]+)"/g)].map((m) => m[1]));

const start = s.indexOf('const actions = {');
const end = s.indexOf('\n  };', start);
const block = s.slice(start, end);

const keys = new Set(
  [...block.matchAll(/^ {4}(?:async )?([A-Za-z][\w]*)\s*\(/gm)].map((m) => m[1])
);

console.log('data-act в разметке (' + inHtml.size + '):');
console.log('  ' + [...inHtml].sort().join(', '));
console.log('\nключи в actions (' + keys.size + '):');
console.log('  ' + [...keys].sort().join(', '));

const broken = [...inHtml].filter((a) => {
  const camel = a.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  return !keys.has(a) && !keys.has(camel);
});
console.log('\nНЕТ обработчика для:', broken.length ? broken.join(', ') : 'все на месте (дефис → camelCase)');

const unused = [...keys].filter((k) => {
  return !inHtml.has(k) && !inHtml.has(k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()));
});
console.log('обработчик без разметки:', unused.length ? unused.join(', ') : 'нет');

process.exit(broken.length ? 1 : 0);

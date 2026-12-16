const fs = require('fs');
const path = require('path');
const manifest = require('../src/services/mimir-crm-manifest');

const ROUTES_DIR = path.join(__dirname, '..', 'src', 'routes');
const files = fs.readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.js'));

const decls = [];
for (const f of files) {
  const src = fs.readFileSync(path.join(ROUTES_DIR, f), 'utf8');
  for (const m of src.matchAll(/fastify\.(get|post|put|patch|delete)\(\s*'([^']+)'/g)) {
    decls.push({ file: f, method: m[1].toUpperCase(), route: m[2] });
  }
}
console.log('объявлений в файлах роутов:', decls.length);

let ok = 0;
const missing = [];
for (const e of manifest.MANIFEST) {
  const tail = e.path.replace(/^\/api\/[^/]+/, '') || '/';
  const hit = decls.some((d) => d.method === e.method && d.route === tail);
  if (hit) ok += 1;
  else missing.push(e.id + ' → ' + e.method + ' ' + e.path + '  (хвост: ' + tail + ')');
}

console.log('\nподтверждено:', ok, 'из', manifest.MANIFEST.length);
if (missing.length) {
  console.log('\nНЕ НАЙДЕНО в файлах роутов:');
  missing.forEach((x) => console.log('  ' + x));
}
process.exit(missing.length ? 1 : 0);

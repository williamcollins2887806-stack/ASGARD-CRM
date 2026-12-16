/**
 * Единство структуры карточек: у товара и у единицы одинаковый набор
 * вкладок в одинаковом порядке. Единица может иметь дополнительные
 * (ТО, QR) — они физически есть только у экземпляра, но общие вкладки
 * обязаны совпадать по порядку и названию.
 */
const fs = require('fs');
const path = require('path');

let pass = 0; let fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass += 1; console.log('OK   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.log('FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

const prod = fs.readFileSync(path.join(__dirname, '..', 'public', 'assets', 'js', 'warehouse-v2.js'), 'utf8');
const eq = fs.readFileSync(path.join(__dirname, '..', 'public', 'assets', 'js', 'warehouse-v2-equipment.js'), 'utf8');

function tabsOf(src, attr) {
  const re = new RegExp('data-' + attr + '="([a-z]+)"[^>]*>([^<]+)<', 'g');
  const out = [];
  let m;
  while ((m = re.exec(src))) out.push({ key: m[1], label: m[2].replace(/\s*\$\{[^}]*\}/g, '').trim() });
  return out;
}

// карточка товара — вкладки data-pt
const pStart = prod.indexOf('id="wh2p-tabs"');
const pBlock = prod.slice(pStart, pStart + 900);
const pTabs = [...pBlock.matchAll(/data-pt="([a-z]+)"[^>]*>([^<]+)</g)].map((m) => ({ key: m[1], label: m[2].trim() }));

// карточка единицы — вкладки data-ct
const eStart = eq.indexOf('id="wh2c-tabs"');
const eBlock = eq.slice(eStart, eStart + 1200);
const eTabs = [...eBlock.matchAll(/data-ct="([a-z]+)"[^>]*>([^<]+)</g)].map((m) => ({
  key: m[1],
  label: m[2].replace(/\$\{[^}]*\}/g, '').trim(),
}));

ok(pTabs.length >= 3, 'у товара есть вкладки', pTabs.map((t) => t.label).join(' · '));
ok(eTabs.length >= 3, 'у единицы есть вкладки', eTabs.map((t) => t.label).join(' · '));

const pKeys = pTabs.map((t) => t.key);
const eKeys = eTabs.map((t) => t.key);
const missingInEq = pKeys.filter((k) => !eKeys.includes(k));
const missingInProd = eKeys.filter((k) => !pKeys.includes(k));
ok(missingInEq.length === 0, 'все вкладки товара есть у единицы', missingInEq.join(',') || 'нет пропусков');
ok(missingInProd.every((k) => ['maint', 'qr'].includes(k)),
  'у единицы только физические доп. вкладки (ТО, QR)', missingInProd.join(',') || 'нет');

// общий префикс должен совпадать по порядку
const common = pKeys.filter((k) => eKeys.includes(k));
const pCommon = pKeys.filter((k) => common.includes(k));
const eCommon = eKeys.filter((k) => common.includes(k));
ok(JSON.stringify(pCommon) === JSON.stringify(eCommon),
  'общие вкладки идут в одном порядке', 'товар=' + pCommon.join('>') + ' | единица=' + eCommon.join('>'));

// подписи совпадают
const labelMismatch = pTabs
  .filter((t) => eTabs.find((x) => x.key === t.key))
  .filter((t) => eTabs.find((x) => x.key === t.key).label !== t.label);
ok(labelMismatch.length === 0, 'подписи общих вкладок совпадают',
  labelMismatch.map((t) => t.key + ': ' + t.label).join(', ') || 'совпадают');

// панели: у товара для каждой вкладки есть data-pp
for (const t of pTabs) {
  ok(prod.includes(`data-pp="${t.key}"`), `у товара есть панель для вкладки «${t.label}»`);
}

// «Документы» присутствуют в обеих карточках и используют один компонент
ok(prod.includes('_mountProductDocs') && prod.includes('Wh2Docs.mount'),
  'товар монтирует документы через общий Wh2Docs');
ok(eq.includes('Wh2Docs.markup') && eq.includes('Wh2Docs.bind'),
  'единица рисует документы через общий Wh2Docs');

console.log('\nИТОГ: ' + (fail === 0 ? 'OK' : 'FAIL') + ' (' + pass + '/' + (pass + fail) + ')');
process.exit(fail === 0 ? 0 : 1);

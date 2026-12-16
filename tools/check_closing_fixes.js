// Контроль: после разрешения конфликтов все ключевые фиксы на месте.
const fs = require('fs');

const modal = fs.readFileSync('public/assets/js/closing-request-modal.js', 'utf8');
const css = fs.readFileSync('public/assets/css/closing-request-modal.css', 'utf8');

const checks = [
  ['actName (клик по «нет почты» живой)', modal.includes('actions[act] || actions[actName(act)]')],
  ['кнопка focus-email', modal.includes('data-act="focus-email"')],
  ['слой предпросмотра', modal.includes('renderPreviewLayer')],
  ['canStart (право отправки с сервера)', modal.includes('canStart')],
  ['Bearer-авторизация', modal.includes('authHeaders')],
  ['toggle-all по el.checked', modal.includes('const shouldSelect = el.checked')],
  ['CSS без маркеров', !/^<<<<<<< /m.test(css)],
  ['модалка без маркеров', !/^<<<<<<< /m.test(modal)],
];

console.log('контроль фиксов в модалке:');
let fail = 0;
for (const [name, ok] of checks) {
  if (!ok) fail++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}`);
}
console.log(fail === 0 ? '\nИТОГ: все фиксы на месте' : `\nИТОГ: потеряно ${fail}`);
process.exit(fail ? 1 : 0);

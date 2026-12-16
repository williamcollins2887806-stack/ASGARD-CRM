'use strict';
/**
 * Контактное лицо = сотрудник, который работает с Мимиром.
 * Проверяем от имени реального РП (Андросов) и админа.
 */
const path = require('path');
const fs = require('fs');
const ROOT = '/var/www/asgard-crm';
const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));
const db = require(path.join(ROOT, 'src', 'services', 'db'));
const ExcelJS = require(path.join(ROOT, 'node_modules', 'exceljs'));

let pass = 0; let fail = 0;
function ok(label, cond, note) {
  if (cond) { pass += 1; console.log('PASS ' + label + (note ? ' — ' + note : '')); }
  else { fail += 1; console.log('FAIL ' + label + (note ? ' — ' + note : '')); }
}
const J = (s) => { try { return JSON.parse(s); } catch (_) { return null; } };

(async () => {
  const people = (await db.query(
    `SELECT id, name, role, phone, email FROM users
      WHERE is_active IS NOT false AND role IN ('PM','ADMIN')
      ORDER BY (role='PM') DESC, id LIMIT 3`)).rows;

  for (const person of people) {
    const dir = path.join(ROOT, 'agent_files', String(person.id));
    fs.mkdirSync(dir, { recursive: true });
    const name = 'contact-' + person.id + '-' + Date.now() + '.xlsx';
    const abs = path.join(dir, name);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('КП');
    ws.getCell('A1').value = 'Наименование организации';
    ws.getCell('A2').value = 'Контактное лицо';
    ws.getCell('A3').value = 'Телефон';
    await wb.xlsx.writeFile(abs);

    const call = async (n, a) => String(await tools.executeTool(db, person, n, a || {}, {}) || '');
    const f = J(await call('fill_form', { path: name, auto: true }));

    const fields = (f && f.fields) || [];
    const contact = fields.find((x) => /контактное лицо/i.test(x.label || ''));
    const phone = fields.find((x) => /телефон/i.test(x.label || ''));

    ok(person.name + ': контактное лицо = он сам',
      !!contact && String(contact.value || '').indexOf(person.name) !== -1,
      contact ? ('«' + contact.label + '» = ' + contact.value) : 'поле не найдено');
    ok(person.name + ': телефон = его телефон',
      !!phone && String(phone.value || '').replace(/\D/g, '').slice(-10)
        === String(person.phone || '').replace(/\D/g, '').slice(-10),
      phone ? ('«' + phone.label + '» = ' + phone.value) : 'поле не найдено');

    try { fs.unlinkSync(abs); } catch (_) {}
    const made = (f && f.path) ? path.join(ROOT, f.path) : null;
    if (made) { try { fs.unlinkSync(made); } catch (_) {} }
  }

  console.log('\n' + '='.repeat(50));
  console.log(fail ? ('ПРОВАЛОВ: ' + fail) : ('ВСЁ ЗЕЛЁНОЕ: ' + pass + ' проверок'));
  await db.end();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('ERR ' + e.message); process.exit(1); });

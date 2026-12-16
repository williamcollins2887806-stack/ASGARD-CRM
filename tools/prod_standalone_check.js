'use strict';
/**
 * Живая проверка НА ПРОДЕ: заполнение без тендера и правка Word.
 * Короткий скрипт: создаёт файлы, проверяет, убирает за собой.
 */
const fs = require('fs');
const path = require('path');
const ROOT = '/var/www/asgard-crm';
const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));
const db = require(path.join(ROOT, 'src', 'services', 'db'));
const ExcelJS = require(path.join(ROOT, 'node_modules', 'exceljs'));
const PizZip = require(path.join(ROOT, 'node_modules', 'pizzip'));

let pass = 0; let fail = 0;
function ok(label, cond, note) {
  if (cond) { pass += 1; console.log('PASS ' + label + (note ? ' — ' + note : '')); }
  else { fail += 1; console.log('FAIL ' + label + (note ? ' — ' + note : '')); }
}
const J = (s) => { try { return JSON.parse(s); } catch (_) { return null; } };

(async () => {
  const user = (await db.query(
    "SELECT id, role FROM users WHERE role='ADMIN' AND is_active IS NOT false LIMIT 1")).rows[0];
  const dir = path.join(ROOT, 'agent_files', String(user.id));
  fs.mkdirSync(dir, { recursive: true });
  const call = async (n, a) => String(await tools.executeTool(db, user, n, a || {}, {}) || '');
  const stamp = Date.now();
  const xlsx = 'sa-' + stamp + '.xlsx';
  const docx = 'sa-' + stamp + '.docx';
  const made = [];

  try {
    // ── Excel без тендера ────────────────────────────────────────────
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('КП');
    ws.getCell('A1').value = 'Наименование организации';
    ws.getCell('A2').value = 'ИНН';
    ws.getCell('A3').value = 'Телефон';
    ws.getCell('A4').value = 'Контактное лицо';
    await wb.xlsx.writeFile(path.join(dir, xlsx));
    made.push(path.join(dir, xlsx));

    const an = await call('analyze_form', { path: xlsx });
    ok('analyze_form БЕЗ tender_id', /Форма «/.test(an), an.replace(/\s+/g, ' ').slice(0, 100));

    const f = J(await call('fill_form', { path: xlsx, auto: true }));
    ok('fill_form БЕЗ tender_id заполнил', !!f && f.ok === true && f.filled > 0,
      f ? ('полей: ' + f.filled + ', attached_to: ' + f.attached_to) : String(f).slice(0, 140));
    ok('результат НЕ привязан к тендеру', !!f && f.attached_to === 'agent_files',
      f ? String(f.attached_to) : '');
    if (f && f.path) made.push(path.join(ROOT, f.path));

    // ручные values
    const f2 = J(await call('fill_form', {
      path: xlsx, values: { 'Контактное лицо': 'Петров П.П.' }, auto: true
    }));
    const hasManual = f2 && Array.isArray(f2.fields)
      && f2.fields.some((x) => /Петров/.test(String(x.value || '')));
    ok('ручные values подставлены', !!(f2 && f2.ok) && hasManual,
      hasManual ? 'Петров П.П. в полях' : (f2 ? ('полей ' + f2.filled) : String(f2).slice(0, 100)));
    if (f2 && f2.path) made.push(path.join(ROOT, f2.path));

    // ── Word: правка ─────────────────────────────────────────────────
    const zip = new PizZip();
    zip.file('[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    zip.file('_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
    zip.file('word/document.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Срок выполнения: тридцать дней</w:t></w:r></w:p></w:body></w:document>');
    const docxAbs = path.join(dir, docx);
    fs.writeFileSync(docxAbs, zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' }));
    made.push(docxAbs);

    const ed = J(await call('edit_agent_file', {
      path: docx, find: 'тридцать дней', replace: 'сорок пять дней'
    }));
    ok('edit_agent_file правит docx на проде', !!ed && ed.ok === true,
      ed ? ed.what : String(ed).slice(0, 140));
    const after = new PizZip(fs.readFileSync(docxAbs)).file('word/document.xml').asText();
    ok('правка реально в файле', /сорок пять дней/.test(after), '');
    ok('копия .bak создана', fs.existsSync(docxAbs + '.bak'), '');
    made.push(docxAbs + '.bak');

  } finally {
    let removed = 0;
    for (const f of made) {
      try { fs.unlinkSync(f); removed += 1; } catch (_) { /* нет файла */ }
    }
    ok('уборка: файлы удалены', removed === made.length, removed + ' из ' + made.length);
    await db.end();
  }

  console.log('\n' + '='.repeat(50));
  console.log(fail ? ('ПРОВАЛОВ: ' + fail) : ('ВСЁ ЗЕЛЁНОЕ: ' + pass + ' проверок'));
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('ERR ' + e.message); process.exit(1); });

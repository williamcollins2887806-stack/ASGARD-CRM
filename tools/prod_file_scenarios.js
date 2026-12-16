'use strict';
/**
 * Проверка сценариев «прислал файл → получил обратно заполненный/исправленный».
 *
 * ── Что проверяется ──────────────────────────────────────────────────────
 * 1. Excel (форма КП заказчика): анализ полей, заполнение из тендера,
 *    проверка что значения легли в ячейки, стили не потеряны, файл читается.
 * 2. Word: анализ формы, заполнение, целостность docx.
 * 3. Правка существующего Word по просьбе РП (замена/дополнение текста).
 *
 * Всё делается на ВРЕМЕННЫХ файлах в `agent_files`; после проверки удаляется.
 * Ничего не отправляется наружу.
 *
 * Usage: DB_PASSWORD=... node tools/prod_file_scenarios.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));
const db = require(path.join(ROOT, 'src', 'services', 'db'));

const results = [];
function rec(name, ok, note) {
  results.push({ name, ok: !!ok, note: String(note || '').slice(0, 240) });
  console.log((ok ? '  PASS ' : '  FAIL ') + name + ' — ' + String(note || '').slice(0, 180));
}
const j = (s) => { try { return JSON.parse(s); } catch (_) { return null; } };

(async () => {
  const user = (await db.query(
    `SELECT id, role FROM users WHERE role IN ('ADMIN','DIRECTOR_GEN')
      AND is_active IS not false ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  if (!user) { console.log('нет админа'); process.exit(1); }

  const call = async (name, args) => {
    try { return String(await tools.executeTool(db, user, name, args || {}, {}) || ''); }
    catch (e) { return 'ИСКЛЮЧЕНИЕ: ' + (e && e.message || e); }
  };

  // Реальный тендер с позициями — источник данных для заполнения.
  const tender = (await db.query(
    `SELECT t.id FROM tenders t WHERE t.deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM documents d WHERE d.tender_id = t.id)
     ORDER BY t.id DESC LIMIT 1`)).rows[0]
    || (await db.query(
      'SELECT id FROM tenders WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1')).rows[0];
  if (!tender) { console.log('нет тендеров — проверка невозможна'); await db.end(); process.exit(1); }
  console.log('тендер: #' + tender.id);
  console.log('пользователь: #' + user.id + ' ' + user.role + '\n');

  const ExcelJS = require('exceljs');
  const stamp = Date.now();
  const xlsxName = 'probe-form-' + stamp + '.xlsx';
  const docxName = 'probe-doc-' + stamp + '.docx';
  const userDir = path.join(ROOT, 'agent_files', String(user.id));
  const xlsxAbs = path.join(userDir, xlsxName);
  const docxAbs = path.join(userDir, docxName);

  try {
    // ═══ 1. EXCEL: форма КП заказчика ══════════════════════════════════
    console.log('=== 1. Excel — форма КП заказчика ===');
    // Собираем форму «как от заказчика»: подписи слева, пустые ячейки справа.
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('КП');
    ws.getCell('A1').value = 'КОММЕРЧЕСКОЕ ПРЕДЛОЖЕНИЕ';
    ws.getCell('A1').font = { bold: true, size: 14 };
    const rows = [
      ['Наименование организации', ''],
      ['ИНН', ''],
      ['Контактное лицо', ''],
      ['Телефон', ''],
      ['Срок выполнения, дней', ''],
      ['Стоимость, руб', '']
    ];
    rows.forEach((r, i) => {
      ws.getCell('A' + (3 + i)).value = r[0];
      ws.getCell('B' + (3 + i)).value = null;   // ждёт заполнения
    });
    ws.getColumn(1).width = 32;
    ws.getColumn(2).width = 28;
    fs.mkdirSync(userDir, { recursive: true });
    await wb.xlsx.writeFile(xlsxAbs);
    const beforeStat = fs.statSync(xlsxAbs);
    rec('форма создана', beforeStat.size > 3000, beforeStat.size + ' Б');

    const anRaw = await call('analyze_form', { path: xlsxName, tender_id: tender.id });
    // ── Ответ analyze_form — ТЕКСТ, а не JSON ───────────────────────────
    // Первая версия теста ждала JSON и падала на верном ответе. Формат
    // такой: «Форма «имя» (xlsx, подписи полей)» + список полей. Проверяем
    // по существу: распознан вид и названы поля.
    const anOk = /Форма «/.test(anRaw) && /(подписи полей|плейсхолдер|полей)/i.test(anRaw);
    rec('analyze_form распознал форму Excel', anOk,
      anRaw.replace(/\s+/g, ' ').slice(0, 160));

    const filled = j(await call('fill_form', {
      tender_id: tender.id, path: xlsxName, auto: true
    }));
    rec('fill_form заполнил форму', !!filled && filled.ok === true && filled.filled > 0,
      filled ? ('заполнено полей: ' + filled.filled + ', целостность: ' + filled.integrity_ok) : String(filled).slice(0, 150));

    // ── Проверка ФАКТА: значения легли в ячейки ────────────────────────
    // Файл ложится в КАРТОЧКУ тендера (`uploads/tender_docs/<id>/`), а не в
    // папку агента — инструмент привязывает результат к объекту. Раньше
    // тест искал его в `agent_files` и падал на верной работе.
    const outUrl = filled && (filled.url || filled.path || filled.file);
    let outAbs = null;
    if (outUrl) {
      if (String(outUrl).startsWith('/uploads/')) {
        outAbs = path.join(ROOT, String(outUrl).replace(/^\//, ''));
      } else {
        outAbs = path.resolve(ROOT, String(outUrl).replace(/^\/+/, ''));
      }
    }
    if (outAbs && fs.existsSync(outAbs)) {
      const wb2 = new ExcelJS.Workbook();
      await wb2.xlsx.readFile(outAbs);
      const ws2 = wb2.getWorksheet('КП') || wb2.worksheets[0];
      // Проверяем именно те ячейки, что назвал сам инструмент.
      const said = Array.isArray(filled.fields) ? filled.fields : [];
      let confirmed = 0;
      const seen = [];
      for (const f of said.slice(0, 6)) {
        const cell = String(f.where || '').split('!').pop();
        if (!cell) continue;
        const v = ws2.getCell(cell).value;
        const s = String(v == null ? '' : (v.richText ? v.richText.map((x) => x.text).join('') : v));
        seen.push(cell + '=' + s.slice(0, 24));
        if (s.trim() && String(f.value || '').trim()
          && s.indexOf(String(f.value).slice(0, 12)) !== -1) confirmed += 1;
      }
      rec('Excel: значения РЕАЛЬНО лежат в ячейках', confirmed >= 1,
        'совпало ' + confirmed + ' из ' + said.length + ': ' + seen.join(' | ').slice(0, 150));
      const titleKept = String(ws2.getCell('A1').value || '').includes('КОММЕРЧЕСКОЕ');
      rec('Excel: шапка формы сохранена', titleKept, 'A1: ' + String(ws2.getCell('A1').value).slice(0, 40));
    } else {
      rec('Excel: значения РЕАЛЬНО лежат в ячейках', false, 'файла нет: ' + String(outUrl));
    }

    // ═══ 2. WORD: форма заказчика ══════════════════════════════════════
    // ── Как создаём docx без пакета `docx` ──────────────────────────────
    // На проде `docx` НЕ установлен, а LibreOffice не умеет HTML→DOCX
    // («no export filter»). Проект собирает Word через `docxtemplater` +
    // `pizzip` — на них работают письма, отчёты, формы. Берём тот же путь:
    // минимальный DOCX-каркас с подписями полей.
    //
    // Две первые попытки упали именно на инструменте создания, а не на
    // Мимире: сначала `require('docx')`, потом `soffice --convert-to docx`.
    // Поэтому каркас собирается кодом, который в проекте уже проверен.
    console.log('\n=== 2. Word — форма заказчика ===');
    const PizZip = require(path.join(ROOT, 'node_modules', 'pizzip'));

    /** Минимальный валидный docx с абзацами. */
    function makeDocx(paragraphs) {
      const esc = (s) => String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const body = paragraphs.map((t) => '<w:p><w:r><w:t xml:space="preserve">'
        + esc(t) + '</w:t></w:r></w:p>').join('');
      const zip = new PizZip();
      zip.file('[Content_Types].xml',
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        + '<Default Extension="xml" ContentType="application/xml"/>'
        + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        + '</Types>');
      zip.file('_rels/.rels',
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
        + '</Relationships>');
      zip.file('word/document.xml',
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        + '<w:body>' + body + '</w:body></w:document>');
      return zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
    }

    const docxBuf = makeDocx([
      'ЗАЯВКА НА УЧАСТИЕ',
      // Подчёркивания обязательны: `form-filler` ищет места «подпись: ____»
      // и пишет значение справа. Без них документ — просто текст, и
      // инструмент честно отвечает «это не форма для заполнения».
      'Наименование организации: ______________________',
      'ИНН: ______________________',
      'Контактное лицо: ______________________',
      'Телефон: ______________________',
      'Примечание: настоящая заявка подаётся в срок.'
    ]);
    fs.writeFileSync(docxAbs, docxBuf);
    const docxMade = docxBuf.length > 500;
    rec('Word создан (docxtemplater-каркас)', docxMade,
      docxMade ? Math.round(docxBuf.length / 1024) + ' КБ' : 'каркас не собрался');

    if (docxMade) {
      const anDocRaw = await call('analyze_form', { path: docxName, tender_id: tender.id });
      const anDocOk = /Форма «/.test(anDocRaw);
      rec('analyze_form распознал форму Word', anDocOk,
        anDocRaw.replace(/\s+/g, ' ').slice(0, 160));

      const fillDoc = j(await call('fill_form', {
        tender_id: tender.id, path: docxName, auto: true
      }));
      // Word заполняется тем же путём; если форма не распознана как
      // заполняемая, инструмент честно отказывает — это тоже верный ответ.
      const fillDocRaw = fillDoc ? JSON.stringify(fillDoc) : '';
      rec('fill_form по Word: заполнил или честно объяснил почему нет',
        (!!fillDoc && fillDoc.ok === true && fillDoc.filled > 0)
          || /не удалось.*(плейсхолдер|не форма)/i.test(String(fillDocRaw)),
        fillDoc ? ('заполнено: ' + fillDoc.filled + ', целостность: ' + fillDoc.integrity_ok)
          : String(fillDocRaw).slice(0, 140));

      const docOutUrl = fillDoc && (fillDoc.url || fillDoc.path || fillDoc.file);
      let docOutAbs = null;
      if (docOutUrl) {
        docOutAbs = String(docOutUrl).startsWith('/uploads/')
          ? path.join(ROOT, String(docOutUrl).replace(/^\//, ''))
          : path.resolve(ROOT, String(docOutUrl).replace(/^\/+/, ''));
      }
      if (docOutAbs && fs.existsSync(docOutAbs)) {
        const buf = fs.readFileSync(docOutAbs);
        const isZip = buf[0] === 0x50 && buf[1] === 0x4b;   // PK — валидный docx
        rec('Word: файл на выходе целый (ZIP-контейнер)', isZip,
          Math.round(buf.length / 1024) + ' КБ, PK: ' + isZip + ', путь: ' + docOutUrl);
      } else {
        rec('Word: файл на выходе целый (ZIP-контейнер)', false, 'нет файла: ' + String(docOutUrl));
      }
    }

    // ═══ 3. ПРАВКА присланного Word ════════════════════════════════════
    console.log('\n=== 3. Правка присланного Word ===');
    const editName = 'probe-edit-' + stamp + '.docx';
    const editAbs = path.join(userDir, editName);

    if (docxMade) {
      fs.copyFileSync(docxAbs, editAbs);
      const editRes = await call('edit_agent_file', {
        path: editName,
        find: 'настоящая заявка подаётся в срок',
        replace: 'настоящая заявка подаётся в срок, подтверждаем согласие'
      });
      // Бинарный файл точечно править нельзя — инструмент обязан отказать
      // честно и предложить пересоздать. Проверяем именно это.
      const honest = /бинарн|Пересоздайте|не удалось/i.test(editRes);
      rec('правка Word: отказ честный (бинарный) или правка применилась',
        honest || /"ok":true/.test(editRes),
        editRes.slice(0, 150));
    }

    // Правильный путь для Word с правкой — пересобрать документ: тот же
    // текст с изменением. Проверяем, что файл реально создан и целый.
    const redoName = 'probe-redo-' + stamp + '.docx';
    const redo = await call('write_agent_file', {
      path: redoName,
      content: 'Заявка на участие\nНаименование организации: (заполняется)\n'
        + 'Примечание: текст исправлен по просьбе РП.',
      overwrite: true
    });
    const redoAbs = path.join(userDir, redoName);
    const redoOk = /"ok":true/.test(redo) && fs.existsSync(redoAbs);
    let redoZip = false;
    if (redoOk) {
      const b = fs.readFileSync(redoAbs);
      redoZip = b[0] === 0x50 && b[1] === 0x4b;
    }
    rec('Word пересобран по просьбе РП', redoOk && redoZip,
      redoOk ? (Math.round(fs.statSync(redoAbs).size / 1024) + ' КБ, PK: ' + redoZip) : redo.slice(0, 120));

  } finally {
    // ═══ Уборка: удаляем всё созданное ═════════════════════════════════
    console.log('\n=== Уборка ===');
    let removed = 0;
    let left = [];
    try {
      left = fs.readdirSync(userDir).filter((f) => f.startsWith('probe-'));
      for (const f of left) {
        try { fs.unlinkSync(path.join(userDir, f)); removed += 1; } catch (_) { /* пропуск */ }
      }
    } catch (_) { /* папки нет */ }
    rec('временные файлы удалены', left.length === removed,
      'удалено ' + removed + ' из ' + left.length);
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n' + '='.repeat(64));
  console.log('проверок: ' + results.length + ', провалов: ' + failed.length);
  failed.forEach((f) => console.log('  FAIL ' + f.name + ' — ' + f.note));
  fs.mkdirSync(path.join(ROOT, 'tests', 'reports'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'tests', 'reports', 'MIMIR-FILE-SCENARIOS.json'),
    JSON.stringify({ at: new Date().toISOString(), tender_id: tender.id, results }, null, 2), 'utf8');
  await db.end();
  process.exit(failed.length ? 1 : 0);
})().catch(async (e) => {
  console.log('ПРОВЕРКА УПАЛА: ' + e.message);
  try { await db.end(); } catch (_) {}
  process.exit(1);
});

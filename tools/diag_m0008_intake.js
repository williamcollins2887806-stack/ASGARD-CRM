/**
 * Почему счёт М-0008 из письма 5673 не попал в реестр.
 *
 * Прогоняем настоящий intake на копии: смотрим, что он вернёт.
 * НИЧЕГО не пишем — только диагностика (dry: смотрим до intakeEmail).
 */
const path = require('path');
const { Pool } = require(path.resolve(__dirname, '..', 'node_modules', 'pg'));

const EMAIL_ID = Number(process.env.EMAIL_ID || 5673);

const pool = new Pool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: process.env.DB_NAME || 'asgard_crm',
});

(async () => {
  const { rows: em } = await pool.query(
    `SELECT id, subject, from_email, body_text, body_html, email_type FROM emails WHERE id = $1`, [EMAIL_ID]);
  const email = em[0];
  if (!email) { console.log('письмо не найдено'); await pool.end(); return; }

  console.log(`письмо ${email.id}: ${email.subject}`);
  console.log(`  body_text: ${String(email.body_text || '').length} символов`);
  console.log(`  body_html: ${String(email.body_html || '').length} символов`);

  const { rows: atts } = await pool.query(
    `SELECT id, filename, mime_type, file_path, is_inline FROM email_attachments WHERE email_id = $1 ORDER BY id`,
    [EMAIL_ID]);

  console.log(`\nвложений: ${atts.length}`);
  const fs = require('fs');
  for (const a of atts) {
    const rel = String(a.file_path || '').replace(/^\/?uploads\//i, '').replace(/^[\\/]+/, '');
    const baseUploads = path.resolve(process.env.UPLOAD_DIR || process.env.UPLOADS_DIR || path.join(process.cwd(), 'uploads'));
    const full = path.isAbsolute(String(a.file_path || '')) ? String(a.file_path) : path.join(baseUploads, rel);
    const exists = fs.existsSync(full);
    const size = exists ? fs.statSync(full).size : 0;
    console.log(`  #${a.id} ${a.filename}`);
    console.log(`      mime=${a.mime_type} inline=${a.is_inline} exists=${exists} size=${size}`);
    console.log(`      путь: ${full}`);
  }

  // Ключевые фильтры intake — воспроизводим их вручную
  const looksLikeInvoice = (txt) => /сч[её]т|инн|бИК|р\/с|к\/с|к оплате|итого|ндс/i.test(String(txt || ''));
  const DOC_LIKE_RE = /(универсальн\S*\s+передаточн|(?<![а-яё])УПД(?![а-яё])|сч[её]т[-\s]*фактур|кассов\S*\s+чек|товарн\S*\s+чек|торг[-\s]?12|(?<![а-яё])акт(?![а-яё])|заявка\s+на|заявк[аи]\s*№)/i;

  console.log('\n--- почему вложение не попало в invoices ---');
  const isSpreadsheet = (a) => {
    const mt = String(a.mime_type || '');
    const fn = String(a.filename || a.file_path || '');
    return /spreadsheet|ms-excel|officedocument\.spreadsheet/i.test(mt) || /\.xlsx?$/i.test(fn);
  };
  const invoiceAtts = atts.filter((a) => !a.is_inline && (
    /pdf|image\//i.test(a.mime_type || '') || isSpreadsheet(a)));
  console.log(`invoiceAtts (после фильтра mime): ${invoiceAtts.length}`);

  for (const a of invoiceAtts) {
    const rel = String(a.file_path || '').replace(/^\/?uploads\//i, '').replace(/^[\\/]+/, '');
    const baseUploads = path.resolve(process.env.UPLOAD_DIR || process.env.UPLOADS_DIR || path.join(process.cwd(), 'uploads'));
    const full = path.isAbsolute(String(a.file_path || '')) ? String(a.file_path) : path.join(baseUploads, rel);

    let text = '';
    if (/pdf/i.test(a.mime_type || '') && fs.existsSync(full)) {
      try {
        const ocr = require(path.resolve(__dirname, '..', 'src/services/pdf-ocr'));
        const res = await ocr.ocrPdfPath(full, a.filename);
        text = (res && res.text) || '';
      } catch (e) { console.log(`  OCR FAIL ${a.filename}: ${e.message.slice(0, 100)}`); }
    }
    console.log(`\n  ${a.filename}: текст ${String(text).length} символов`);
    if (text) {
      console.log(`    looksLikeInvoice: ${looksLikeInvoice(text)}`);
      console.log(`    DOC_LIKE_RE: ${DOC_LIKE_RE.test(text)}`);
      console.log(`    начало: ${text.slice(0, 150).replace(/\s+/g, ' ')}`);
    } else {
      console.log('    << ПУСТОЙ ТЕКСТ — файл не прочитан');
    }
  }

  await pool.end();
})();

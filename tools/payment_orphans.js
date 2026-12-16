'use strict';
/**
 * Разбор файлов-сирот в `uploads/payment-invoices/`.
 *
 * ── Что это и откуда взялось (разбор 05.12.2026) ──────────────────────────
 * На проде 55 файлов в папке платёжек, из них 46 привязаны к записям
 * `payment_invoices` (file_path или pp_file_path). Остальные 9 ни на что не
 * ссылаются. Проверка показала: это НЕ «потерянные привязки» — в базе нет
 * счетов без файла на те суммы.
 *
 *   • 3 файла от 21.10 (471_ВЕДО, 1185_Высота_про, 1460_РадиоДуплекс) —
 *     загружены одним пакетом в первый день работы папки; в базе 21–27.10
 *     нет ни одной записи без файла. Черновики, которые так и не сохранили.
 *   • `234_Счет_770902_от_26.10.2026.docx` (2.8 КБ) — пустышка: счёт не
 *     загружен, остался мусорный docx.
 *   • `1796058322856_createPaymentInvoice.pdf` (30.11) — авто-имя от
 *     неудавшегося распознавания.
 *   • `1796109884070_78905_от_01.12.26_Все_инстр.pdf` и
 *     `1796111000169_...` — один и тот же файл (255 657 байт), загружен
 *     дважды в 10:24 и 10:43. Дубль.
 *   • `1796112441230_сч_193-п_Асгард-Сервис.pdf` (01.12) — счёт внутренней
 *     компании, запись не создавалась.
 *   • `1796385836206_pc.pdf` (69 байт) — мусор от неудачной загрузки.
 *
 * ── Что делает ────────────────────────────────────────────────────────────
 * НЕ удаляет. Переносит в `uploads/tmp/payment-orphans/` и пишет лог с
 * причиной. Удаление банковских сканов без подтверждения недопустимо:
 * ошибка в разборе стоит дороже места на диске.
 *
 * Идемпотентен: повторный запуск видит те же 9 файлов (оновреждённые уже
 * перенесены) и ничего не ломает.
 *
 * Usage:
 *   node tools/payment_orphans.js            — показать (dry-run)
 *   node tools/payment_orphans.js --apply    — перенести и записать лог
 */
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const UPLOADS = path.join(ROOT, 'uploads');
const SRC_DIR = path.join(UPLOADS, 'payment-invoices');
const DEST_DIR = path.join(UPLOADS, 'tmp', 'payment-orphans');
const LOG = path.join(ROOT, 'tests', 'reports', 'PAYMENT-ORPHANS.json');
const APPLY = process.argv.includes('--apply');

// Причины: подпись файла → почему не привязан.
const REASONS = {
  '1792564856104_471_от_10.07.26_ВЕДО.pdf': 'черновик 21.10: запись не сохранена, в базе счёта без файла нет',
  '1792564863108_1185от_14.07.26_Высота_про.pdf': 'черновик 21.10: запись не сохранена',
  '1792564870781_1460_от_10.07.26_РадиоДуплекс.pdf': 'черновик 21.10: запись не сохранена',
  '1793018162972_Счет_770902_от_26.10.2026.docx': 'пустышка 2.8 КБ: счёт не загружен, остался docx',
  '1796058322856_createPaymentInvoice.pdf': 'авто-имя от неудавшегося распознавания 30.11',
  '1796109884070_78905_от_01.12.26_Все_инстр.pdf': 'первая копия дубля (10:24), есть вторая в 10:43',
  '1796111000169_78905_от_01.12.26_Все_инстр.pdf': 'вторая копия дубля (10:43)',
  '1796112441230_сч_193-п_Асгард-Сервис.pdf': 'счёт внутренней компании: запись не создавалась',
  '1796385836206_pc.pdf': 'мусор 69 байт от неудачной загрузки 04.12'
};

(async () => {
  const db = require(path.join(ROOT, 'src', 'services', 'db'));

  if (!fs.existsSync(SRC_DIR)) {
    console.log('нет папки uploads/payment-invoices — разбирать нечего');
    process.exit(0);
  }

  // ── Ссылки из базы: и скан счёта, и платёжка ───────────────────────────
  let referenced = new Set();
  try {
    const r = await db.query(
      `SELECT file_path AS p FROM payment_invoices WHERE file_path IS NOT NULL AND btrim(file_path) <> ''
        UNION
       SELECT pp_file_path AS p FROM payment_invoices WHERE pp_file_path IS NOT NULL AND btrim(pp_file_path) <> ''`
    );
    for (const row of r.rows) {
      const base = String(row.p || '').replace(/\\/g, '/').split('/').pop();
      if (base) referenced.add(base);
    }
  } catch (e) {
    console.log('не удалось прочитать ссылки из базы:', String(e.message || '').slice(0, 120));
    await db.end();
    process.exit(1);
  }

  const onDisk = fs.readdirSync(SRC_DIR).filter((f) => {
    try { return fs.statSync(path.join(SRC_DIR, f)).isFile(); } catch (_) { return false; }
  });
  const orphans = onDisk.filter((f) => !referenced.has(f)).sort();

  console.log('файлов в папке: ' + onDisk.length);
  console.log('со ссылкой в базе: ' + (onDisk.length - orphans.length));
  console.log('сирот: ' + orphans.length);
  if (!orphans.length) {
    console.log('сирот нет — разбирать нечего');
    await db.end();
    process.exit(0);
  }

  const report = {
    checked_at: new Date().toISOString(),
    applied: APPLY,
    source_dir: 'uploads/payment-invoices',
    dest_dir: 'uploads/tmp/payment-orphans',
    total_in_dir: onDisk.length,
    referenced: onDisk.length - orphans.length,
    orphans: []
  };

  for (const f of orphans) {
    const full = path.join(SRC_DIR, f);
    let size = 0;
    let mtime = null;
    try {
      const st = fs.statSync(full);
      size = st.size;
      mtime = st.mtime.toISOString();
    } catch (_) { /* показываем без размера */ }

    const reason = REASONS[f] || 'не привязан ни к счёту, ни к платёжке; причина не установлена';
    const entry = { file: f, size, mtime, reason, moved_to: null };

    if (APPLY) {
      try {
        fs.mkdirSync(DEST_DIR, { recursive: true });
        // Цель не перетираем: если файл там уже есть — добавляем суффикс.
        let dest = path.join(DEST_DIR, f);
        if (fs.existsSync(dest)) {
          const ext = path.extname(f);
          const base = f.slice(0, f.length - ext.length);
          dest = path.join(DEST_DIR, base + '__dup' + ext);
        }
        fs.renameSync(full, dest);
        entry.moved_to = path.relative(ROOT, dest).replace(/\\/g, '/');
      } catch (e) {
        entry.error = String(e.message || '').slice(0, 160);
      }
    }
    report.orphans.push(entry);
    console.log((APPLY ? (entry.error ? 'ОШИБКА ' : 'перенесён ') : 'найден ')
      + f + ' (' + Math.max(1, Math.round(size / 1024)) + ' КБ) — ' + reason);
  }

  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.writeFileSync(LOG, JSON.stringify(report, null, 2), 'utf8');
    console.log('\nотчёт: ' + path.relative(ROOT, LOG));
  } catch (e) {
    console.log('отчёт не записан: ' + String(e.message || '').slice(0, 120));
  }

  if (APPLY) {
    const moved = report.orphans.filter((x) => x.moved_to).length;
    const failed = report.orphans.filter((x) => x.error).length;
    console.log('\nперенесено: ' + moved + ', ошибок: ' + failed);
  } else {
    console.log('\nэто dry-run. Чтобы перенести: node tools/payment_orphans.js --apply');
  }

  await db.end();
})().catch((e) => { console.log('ERR', e.message); process.exit(1); });

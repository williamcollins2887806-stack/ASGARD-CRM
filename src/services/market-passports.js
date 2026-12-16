'use strict';
/**
 * Паспорта на карточках маркетплейса: список / загрузка / отдача файла.
 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const UPLOAD_SUBDIR = 'equipment-passports';

/** Допустимые расширения скана. HTML/SVG/JS не принимаем: они исполняются
 *  в том же origin, что и CRM, то есть «паспорт» стал бы постоянным XSS. */
const ALLOWED_EXT = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.gif',
  '.doc', '.docx', '.xls', '.xlsx', '.rtf', '.txt', '.zip']);

function uploadsRoot() {
  return path.join(__dirname, '..', '..', 'uploads');
}

/**
 * Проверка «путь лежит внутри каталога» по границе сегмента.
 * Сравнение голых строк пропускало соседний каталог `uploads-evil`
 * (он начинается с той же строки `.../uploads`) — то есть отдавал файл
 * за пределами uploads. Поэтому сравниваем с завершающим разделителем.
 */
function isInside(root, abs) {
  const base = path.resolve(root);
  const target = path.resolve(abs);
  if (target === base) return true;
  return target.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

function absFromStored(filePath) {
  const rel = String(filePath || '').replace(/^\/+/, '');
  const root = uploadsRoot();
  const abs = path.resolve(root, rel.startsWith('uploads/') ? rel.slice(8) : rel);
  if (!isInside(root, abs)) {
    throw new Error('Недопустимый путь файла');
  }
  return abs;
}

/**
 * Имя каталога для файлов карточки. Ключ архетипа приходит от пользователя
 * и раньше подставлялся в path.join как есть: `market_card_key=../../public/assets/js`
 * записывал файл в веб-корень (проверено 13.12.2026). Оставляем только
 * безопасные символы и запрещаем выход вверх.
 */
function safeSegment(value) {
  const raw = String(value == null ? '' : value).trim();
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')     // «..» не оставляем даже внутри имени
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 80);
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  return cleaned;
}

/**
 * Документы по объекту: единица, товар или ключ архетипа.
 *
 * Условия складываются через OR, а не AND. Документ может быть привязан
 * только к ключу архетипа (например «Сертификаты.pdf» на всю модель) — при
 * AND такой файл не показывался ни на одной карточке, и раздел выглядел
 * пустым при 1050 загруженных файлах (13.12.2026).
 */
/**
 * MIME для отдачи файла — только из белого списка, по расширению.
 * Сохранённый в БД `text/html` не отдаём никогда: браузер исполнит файл
 * в origin CRM. Всё неизвестное уходит как octet-stream (скачать, не открыть).
 */
const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.txt': 'text/plain; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.rtf': 'application/rtf',
  '.zip': 'application/zip',
};

function safeMime(mimeType, fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  const declared = String(mimeType || '').toLowerCase().trim();
  // text/html, image/svg+xml, application/javascript — не пропускаем.
  if (/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(declared)
      && !/html|svg|javascript|ecmascript|x-shockwave/.test(declared)) {
    return declared;
  }
  return 'application/octet-stream';
}

async function listPassports(db, { marketCardKey, equipmentId, equipmentIds, productId } = {}) {
  const params = [];
  const where = [];
  if (marketCardKey) {
    params.push(marketCardKey);
    where.push(`market_card_key = $${params.length}`);
  }
  // Группа единиц одной модели: документ может лежать на любом экземпляре,
  // а карточка считает счётчик по всей группе. Если группу передал фронт —
  // берём её; если пришла одна единица — разворачиваем до группы тем же
  // ключом группировки, что и витрина (название + бренд + модель + архетип).
  const eqIds = (Array.isArray(equipmentIds) ? equipmentIds : [])
    .map((x) => Number(x))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (eqIds.length) {
    params.push(eqIds);
    where.push(`equipment_id = ANY($${params.length}::int[])`);
  } else {
    const one = Number(equipmentId);
    if (Number.isFinite(one) && one > 0) {
      params.push(one);
      const n = params.length;
      where.push(`equipment_id IN (
        SELECT s.id FROM equipment s
        JOIN equipment base ON base.id = $${n}
        WHERE lower(btrim(s.name)) = lower(btrim(base.name))
          AND lower(btrim(COALESCE(s.brand, ''))) = lower(btrim(COALESCE(base.brand, '')))
          AND lower(btrim(COALESCE(s.model, ''))) = lower(btrim(COALESCE(base.model, '')))
          AND COALESCE(s.market_card_key, '') = COALESCE(base.market_card_key, '')
      )`);
    }
  }
  if (productId) {
    params.push(Number(productId));
    where.push(`product_id = $${params.length}`);
  }
  if (!where.length) return [];
  const { rows } = await db.query(
    `SELECT id, market_card_key, equipment_id, product_id,
            passport_number, passport_info, file_path, file_name,
            mime_type, file_size, doc_kind, source_path, created_at
     FROM market_passports
     WHERE ${where.join(' OR ')}
     ORDER BY created_at DESC, id DESC`,
    params
  );
  return rows.map((r) => ({
    ...r,
    download_url: `/api/warehouse/market/passports/${r.id}/file`,
    preview_url: `/api/warehouse/market/passports/${r.id}/file?inline=1`,
  }));
}

async function getPassport(db, id) {
  const { rows } = await db.query(`SELECT * FROM market_passports WHERE id=$1`, [id]);
  return rows[0] || null;
}

async function bumpArchetypeCount(db, marketCardKey) {
  if (!marketCardKey) return;
  await db.query(
    `UPDATE market_card_archetypes a SET
       passport_count = (
         SELECT count(*)::int FROM market_passports p WHERE p.market_card_key = a.key
       ),
       updated_at = NOW()
     WHERE a.key = $1`,
    [marketCardKey]
  );
}

async function createPassport(db, {
  marketCardKey,
  equipmentId,
  productId,
  passportNumber,
  passportInfo,
  docKind,
  sourcePath,
  createdBy,
  fileBuffer,
  originalName,
  mimeType,
}) {
  if (!marketCardKey && !equipmentId && !productId) {
    throw new Error('Нужен market_card_key, equipment_id или product_id');
  }
  // Ключ архетипа — идентификатор, а не путь. Разделители и «..» здесь
  // означают попытку выйти из каталога — отклоняем, а не чистим молча.
  if (marketCardKey && (String(marketCardKey).includes('..')
      || /[\\/]/.test(String(marketCardKey)))) {
    throw new Error('Недопустимый ключ карточки');
  }
  if (!fileBuffer || !fileBuffer.length) {
    throw new Error('Пустой файл паспорта');
  }
  // Расширение определяем по имени, но сверяем со списком допустимых:
  // .html/.svg/.js в uploads — это исполняемый файл в origin CRM.
  const safeExt = path.extname(originalName || '').toLowerCase();
  if (!ALLOWED_EXT.has(safeExt)) {
    throw new Error('Недопустимый тип файла. Разрешены PDF, DOC/DOCX, XLS/XLSX, изображения, TXT, ZIP');
  }
  const digest = crypto.createHash('sha1').update(fileBuffer).digest('hex').slice(0, 16);
  // Ключ архетипа — пользовательский ввод: чистим до одного безопасного сегмента.
  const folder = safeSegment(marketCardKey) || String(equipmentId || productId || 'misc');
  const dirRel = path.join(UPLOAD_SUBDIR, folder);
  const absDir = path.join(uploadsRoot(), dirRel);
  // Вторая линия: даже если чистка пропустит что-то, каталог обязан лежать в uploads.
  if (!isInside(uploadsRoot(), absDir)) {
    throw new Error('Недопустимый каталог для файла');
  }
  await fsp.mkdir(absDir, { recursive: true });
  const fileName = `${Date.now()}_${digest}${safeExt}`;
  const absFile = path.join(absDir, fileName);
  if (!isInside(absDir, absFile)) {
    throw new Error('Недопустимый путь файла');
  }
  await fsp.writeFile(absFile, fileBuffer);
  const stored = path.join(dirRel, fileName).replace(/\\/g, '/');

  const { rows } = await db.query(
    `INSERT INTO market_passports (
       market_card_key, equipment_id, product_id,
       passport_number, passport_info, file_path, file_name,
       mime_type, file_size, source_path, doc_kind, created_by, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW(),NOW())
     RETURNING *`,
    [
      marketCardKey || null,
      equipmentId || null,
      productId || null,
      passportNumber || null,
      passportInfo || null,
      stored,
      originalName || fileName,
      mimeType || null,
      fileBuffer.length,
      sourcePath || null,
      docKind || 'passport',
      createdBy || null,
    ]
  );
  await bumpArchetypeCount(db, marketCardKey);
  const row = rows[0];
  return {
    ...row,
    download_url: `/api/warehouse/market/passports/${row.id}/file`,
    preview_url: `/api/warehouse/market/passports/${row.id}/file?inline=1`,
  };
}

async function updatePassportMeta(db, id, { passportNumber, passportInfo, docKind }) {
  const { rows } = await db.query(
    `UPDATE market_passports SET
       passport_number = COALESCE($2, passport_number),
       passport_info = COALESCE($3, passport_info),
       doc_kind = COALESCE($4, doc_kind),
       updated_at = NOW()
     WHERE id=$1
     RETURNING *`,
    [id, passportNumber ?? null, passportInfo ?? null, docKind ?? null]
  );
  return rows[0] || null;
}

async function deletePassport(db, id) {
  const row = await getPassport(db, id);
  if (!row) return null;
  try {
    const abs = absFromStored(row.file_path);
    if (fs.existsSync(abs)) await fsp.unlink(abs);
  } catch (_) {
    /* файл мог уже отсутствовать */
  }
  await db.query(`DELETE FROM market_passports WHERE id=$1`, [id]);
  await bumpArchetypeCount(db, row.market_card_key);
  return row;
}

module.exports = {
  listPassports,
  getPassport,
  createPassport,
  updatePassportMeta,
  deletePassport,
  absFromStored,
  uploadsRoot,
  isInside,
  safeSegment,
  safeMime,
  UPLOAD_SUBDIR,
  ALLOWED_EXT,
};

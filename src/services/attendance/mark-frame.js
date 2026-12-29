'use strict';

/**
 * Кадр отметки выхода.
 *
 * Файл лежит в private-files/mark-frames и отдаётся только через
 * авторизованный админ-роут. В raw_json base64 не храним: иначе журнал
 * отметок раздувается и кадр утекает в любой ответ, где есть сырое тело.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Файл лежит в src/services/attendance, поэтому до корня проекта три уровня.
const ROOT = path.join(__dirname, '../../../private-files/mark-frames');
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_B64 = 3 * 1024 * 1024;

function kindOf(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

function decodeFrame(value) {
  if (!value || typeof value !== 'string') return null;
  const raw = value.includes(',') ? value.split(',').pop() : value;
  if (!raw || raw.length > MAX_B64) return null;
  let buf;
  try {
    buf = Buffer.from(raw, 'base64');
  } catch (_) {
    return null;
  }
  if (!buf.length || buf.length > MAX_BYTES) return null;
  const kind = kindOf(buf);
  if (!kind) return null;
  return {
    buf,
    kind,
    sha: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

function stripFrame(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const copy = { ...raw };
  delete copy.frame_b64;
  return copy;
}

async function saveMarkFrame(db, markId, value, log) {
  const id = Number(markId);
  if (!id) return null;
  const decoded = decodeFrame(value);
  if (!decoded) return null;

  fs.mkdirSync(ROOT, { recursive: true });
  const name = id + '.' + decoded.kind.ext;
  const abs = path.join(ROOT, name);
  fs.writeFileSync(abs, decoded.buf);

  const rel = 'mark-frames/' + name;
  await db.query(
    `UPDATE attendance_marks
        SET image_sha = $2,
            frame_path = $3,
            raw_json = COALESCE(raw_json, '{}'::jsonb) - 'frame_b64',
            updated_at = NOW()
      WHERE id = $1`,
    [id, decoded.sha, rel]
  );
  if (log) log.info({ markId: id, bytes: decoded.buf.length }, 'attendance_mark_frame_saved');
  return { rel, sha: decoded.sha, mime: decoded.kind.mime };
}

function readMarkFrame(rel) {
  const safe = String(rel || '');
  if (!/^mark-frames\/\d+\.(jpg|png|webp)$/.test(safe)) return null;
  const abs = path.join(__dirname, '../../../private-files', safe);
  if (!abs.startsWith(path.join(__dirname, '../../../private-files/mark-frames') + path.sep)) return null;
  if (!fs.existsSync(abs)) return null;
  const buf = fs.readFileSync(abs);
  const kind = kindOf(buf);
  if (!kind) return null;
  return { buf, mime: kind.mime };
}

module.exports = { decodeFrame, stripFrame, saveMarkFrame, readMarkFrame, kindOf };

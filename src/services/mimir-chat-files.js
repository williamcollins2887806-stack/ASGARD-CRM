'use strict';
/**
 * mimir-chat-files.js — каталог файлов беседы Мимира.
 *
 * ── Зачем (15.12.2026, требование заказчика) ────────────────────────────
 * «Почему нельзя сделать так, чтобы модель знала, где лежат все файлы чата
 * и при необходимости могла прочитать их заново. Или читала не все подряд,
 * а только то, что ей нужно.»
 *
 * Что было:
 *   • в тендерном чате карта документов строилась из `documents` по объекту;
 *   • в ЛИЧНОМ чате карты не было вообще — статический промпт без перечня;
 *   • файл, загруженный в чат, писался в os.tmpdir() и удалялся в finally
 *     сразу после разбора (проверено: mimir_chat_api.js, POST /upload);
 *   • распознанный текст жил ТОЛЬКО в браузере (S.attachments →
 *     attached_documents) и заново резался каждый ход.
 * Следствие: закрыл вкладку — документа нет; «прикрепил паспорт и не
 * разобрал»; перечитать после сжатия контекста нечем.
 *
 * ── Что здесь ───────────────────────────────────────────────────────────
 * Единый КАТАЛОГ поверх трёх хранилищ, а не четвёртое хранилище:
 *   doc         — запись в `documents` (права: assertTenderAccess);
 *   agent_file  — файл в рабочей папке Мимира (права: владелец папки);
 *   chat_upload — файл, загруженный РП в чат (права: user_id беседы).
 * Сами файлы остаются на месте: переселять 8,6 ГБ и ломать RBAC нельзя.
 *
 * Строка каталога отвечает на три вопроса модели:
 *   что есть  → имя, объём, роль, первые символы;
 *   где лежит → source + source_id в синтаксисе `doc:4725`;
 *   как читать→ read_file(source, id, offset, limit).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..', '..');

/** Где живут рабочие файлы Мимира (вне public/, доступ только через роуты). */
const AGENT_FILES_ROOT = path.join(ROOT, 'agent_files');

/** Сколько символов начала файла показываем в каталоге. */
const MAP_HEAD_CHARS = 160;
/** Бюджет каталога в промпте: имена + начала, без полных текстов. */
const MAP_BUDGET_CHARS = parseInt(process.env.MIMIR_FILE_MAP_CHARS || '20000', 10);

// ── Ленивый кэш «есть ли таблица» ───────────────────────────────────────────
// Миграция V565 может быть не применена на контуре: без флага каждый ход
// писал бы в лог одно и то же предупреждение и хоронил настоящие ошибки.
let tableState = null;

async function hasTable(db) {
  if (tableState !== null) return tableState;
  try {
    const r = await db.query("SELECT to_regclass('public.mimir_chat_files') AS t");
    tableState = !!(r.rows[0] && r.rows[0].t);
  } catch (_) {
    tableState = false;
  }
  return tableState;
}

/** Сброс кэша — для тестов и после накатки миграции без рестарта. */
function resetTableCache() { tableState = null; }

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Безопасное имя файла на диске: без разделителей и служебных символов.
 * Кириллица сохраняется — РП должен узнать файл в папке.
 */
function safeFileName(name) {
  const base = path.basename(String(name || 'file'));
  const cleaned = base
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return (cleaned || 'file').slice(0, 180);
}

/**
 * Абсолютный путь, где хранится загруженный в чат файл.
 * Раскладка: agent_files/{uid}/chat/{conversation_id}/{sha[:12]}_имя
 *
 * Почему в agent_files, а не в uploads/: там уже живут файлы, созданные
 * Мимиром, и права считаются по владельцу папки. «Всё про этот чат» лежит
 * рядом, но чужие uid не смешиваются.
 */
function chatUploadPath(userId, conversationId, sha, name) {
  return path.join(
    AGENT_FILES_ROOT,
    String(userId || 0),
    'chat',
    String(conversationId || 0),
    String(sha || '').slice(0, 12) + '_' + safeFileName(name)
  );
}

/**
 * Сохранить загруженный файл на диск и записать его в каталог беседы.
 *
 * Дедупликация двойная:
 *   • по sha256 в пределах беседы — повторная загрузка того же паспорта
 *     не создаёт вторую строку и не запускает OCR заново (инцидент 15.12:
 *     паспорт на 39 страниц разбирали дважды, 15 и 18 минут);
 *   • файл на диске переиспользуется: имя производно от sha.
 *
 * @param {object} db
 * @param {{conversationId:number, userId:number, name:string, mime:string, buf:Buffer, text?:string}} p
 * @returns {Promise<{ok:boolean, id?:number, dedup?:boolean, abs?:string, chars?:number, error?:string}>}
 */
async function storeUpload(db, p) {
  const o = p || {};
  const name = String(o.name || 'файл');
  const buf = o.buf;
  if (!buf || !buf.length) return { ok: false, error: 'пустой файл' };
  const hash = sha256(buf);
  const convId = Number(o.conversationId) || 0;
  const userId = Number(o.userId) || 0;

  if (!(await hasTable(db))) {
    // Миграция не применена: файл всё равно сохраняем на диск (это уже лучше,
    // чем tmpdir), но в каталог не пишем.
    const abs = chatUploadPath(userId, convId, hash, name);
    try {
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, buf);
    } catch (e) {
      return { ok: false, error: 'файл не записан: ' + String(e.message || '').slice(0, 120) };
    }
    return { ok: true, abs, chars: String(o.text || '').length, id: 0, dedup: false };
  }

  const chars = String(o.text || '').length;

  // Уже загружали этот файл в эту беседу — возвращаем прежнюю строку.
  try {
    const ex = await db.query(
      `SELECT id, source_id, chars FROM mimir_chat_files
        WHERE conversation_id = $1 AND sha256 = $2 LIMIT 1`,
      [convId, hash]
    );
    if (ex.rows[0]) {
      return {
        ok: true,
        id: Number(ex.rows[0].id) || 0,
        dedup: true,
        chars: Number(ex.rows[0].chars) || chars,
        abs: chatUploadPath(userId, convId, hash, name)
      };
    }
  } catch (_) { /* нет таблицы/колонки — идём дальше обычным путём */ }

  const abs = chatUploadPath(userId, convId, hash, name);
  try {
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, buf);
  } catch (e) {
    return { ok: false, error: 'файл не записан: ' + String(e.message || '').slice(0, 120) };
  }

  const rel = path.relative(path.join(AGENT_FILES_ROOT, String(userId)), abs)
    .replace(/\\/g, '/');
  try {
    const ins = await db.query(
      `INSERT INTO mimir_chat_files
         (conversation_id, user_id, source, source_id, name, mime, size_bytes, sha256, chars, status)
       VALUES ($1,$2,'chat_upload',$3,$4,$5,$6,$7,$8,'ready')
       ON CONFLICT (conversation_id, sha256) WHERE sha256 IS NOT NULL
       DO UPDATE SET updated_at = NOW()
       RETURNING id`,
      [convId, userId, rel, name, String(o.mime || '') || null, buf.length, hash, chars]
    );
    return {
      ok: true,
      id: Number(ins.rows[0] && ins.rows[0].id) || 0,
      abs,
      chars,
      dedup: false
    };
  } catch (e) {
    // Строка не записалась (нет UNIQUE-конфликта/схемы) — файл уже на диске,
    // это главное: читать его модель сможет.
    return {
      ok: true, abs, chars, id: 0, dedup: false,
      error: 'каталог: ' + String(e.message || '').slice(0, 120)
    };
  }
}

/**
 * Добавить в каталог ссылку на существующий файл (документ объекта или
 * файл, созданный Мимиром). Дедуп по (conversation_id, source, source_id).
 *
 * @param {object} db
 * @param {{conversationId:number, userId:number, source:'doc'|'agent_file', sourceId:string,
 *          name:string, mime?:string, size?:number, chars?:number}} p
 */
async function linkExisting(db, p) {
  const o = p || {};
  const convId = Number(o.conversationId) || 0;
  const src = String(o.source || '');
  const srcId = String(o.sourceId == null ? '' : o.sourceId);
  if (!convId || !src || !srcId) return { ok: false, skipped: true };
  if (!(await hasTable(db))) return { ok: false, skipped: true };
  if (!['doc', 'agent_file'].includes(src)) return { ok: false, skipped: true };

  try {
    const ins = await db.query(
      `INSERT INTO mimir_chat_files
         (conversation_id, user_id, source, source_id, name, mime, size_bytes, chars, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'ready')
       ON CONFLICT (conversation_id, source, source_id) WHERE source_id IS NOT NULL
       DO UPDATE SET name = EXCLUDED.name, chars = EXCLUDED.chars, updated_at = NOW()
       RETURNING id`,
      [
        convId, Number(o.userId) || 0, src, srcId,
        String(o.name || 'файл').slice(0, 500),
        String(o.mime || '') || null,
        Number(o.size) || null,
        Number(o.chars) || 0
      ]
    );
    return { ok: true, id: Number(ins.rows[0] && ins.rows[0].id) || 0 };
  } catch (e) {
    return { ok: false, error: String(e.message || '').slice(0, 160) };
  }
}

/**
 * Список файлов беседы — источник для карты в промпте и для чтения.
 *
 * @param {object} db
 * @param {number} conversationId
 * @param {{limit?:number}} [opts]
 * @returns {Promise<Array<{id:number, source:string, source_id:string, ref:string,
 *   name:string, mime:string, chars:number, status:string, head:string}>>}
 */
async function listFiles(db, conversationId, opts) {
  const convId = Number(conversationId) || 0;
  if (!convId) return [];
  if (!(await hasTable(db))) return [];
  const limit = Math.min(500, Math.max(1, Number(opts && opts.limit) || 200));

  let rows = [];
  try {
    const r = await db.query(
      `SELECT f.id, f.source, f.source_id, f.name, f.mime, f.chars, f.status,
              d.ocr_text AS doc_text
         FROM mimir_chat_files f
         LEFT JOIN documents d ON f.source = 'doc' AND d.id::text = f.source_id
        WHERE f.conversation_id = $1
        ORDER BY f.id ASC
        LIMIT $2`,
      [convId, limit]
    );
    rows = r.rows || [];
  } catch (_) {
    // `documents` может отсутствовать на урезанном контуре — читаем без текста.
    try {
      const r2 = await db.query(
        `SELECT id, source, source_id, name, mime, chars, status
           FROM mimir_chat_files WHERE conversation_id = $1 ORDER BY id ASC LIMIT $2`,
        [convId, limit]
      );
      rows = r2.rows || [];
    } catch (_e) { return []; }
  }

  return rows.map((r) => {
    const text = String(r.doc_text || '');
    const chars = text ? text.length : (Number(r.chars) || 0);
    return {
      id: Number(r.id) || 0,
      source: String(r.source || ''),
      source_id: r.source_id == null ? '' : String(r.source_id),
      ref: String(r.source || '') + ':' + String(r.source_id == null ? '' : r.source_id),
      name: String(r.name || 'файл'),
      mime: String(r.mime || ''),
      chars,
      status: String(r.status || 'ready'),
      head: text ? text.replace(/\s+/g, ' ').trim().slice(0, MAP_HEAD_CHARS) : ''
    };
  });
}

/**
 * Карта файлов для системного промпта.
 *
 * Формат — тот же, что у `buildDocMap` для тендеров, но с источником в
 * каждой строке: `doc:4725`, `agent:12`, `chat:3`. Модель видит ОДИН
 * список и один способ чтения, хотя файлы лежат в разных хранилищах.
 *
 * При переполнении бюджета приоритет отдаётся документам объекта (doc),
 * затем загруженным в чат (chat) — это то, что РП принёс в разговор.
 * Файлы Мимира (agent) он помнит по своему действию.
 *
 * @param {Array} files — результат listFiles
 * @param {{budget?:number}} [opts]
 * @returns {string}
 */
function buildFilesMap(files, opts) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return '';
  const budgetChars = Math.max(2000, Number(opts && opts.budget) || MAP_BUDGET_CHARS);

  const weight = (f) => {
    if (f.source === 'doc') return 0;
    if (f.source === 'chat') return 1;
    return 2;
  };
  const sorted = list.slice().sort((a, b) => (weight(a) - weight(b)) || (a.id - b.id));

  const lineOf = (f) => {
    const kb = f.chars ? Math.max(1, Math.round(f.chars / 1000)) + ' тыс. символ.' : 'объём неизв.';
    let line = '• ' + f.ref + ' «' + f.name.slice(0, 120) + '» — ' + kb;
    if (f.status === 'scanning') line += ' — ⏳ разбирается';
    else if (f.status === 'error') line += ' — ⚠ текст не получен';
    if (f.head) line += '\n  начало: ' + f.head;
    return line;
  };

  const lines = [];
  let used = 0;
  for (const f of sorted) {
    const line = lineOf(f);
    if (used + line.length > budgetChars) {
      lines.push('• …и ещё ' + (sorted.length - lines.length) + ' файлов '
        + '(перечень ограничен; search_files найдёт нужное)');
      break;
    }
    used += line.length;
    lines.push(line);
  }
  return lines.join('\n');
}

/**
 * Полный текст файла из его родного хранилища.
 *
 * Права здесь НЕ проверяются: вызывающий уже сделал это по источнику
 * (assertTenderAccess для doc, владелец папки для agent/chat). Модуль
 * отвечает только за «где взять байты и текст».
 *
 * @param {object} db
 * @param {{source:string, source_id:string, name?:string}} ref
 * @returns {Promise<{ok:boolean, text?:string, abs?:string, name?:string, error?:string}>}
 */
async function readSourceText(db, ref) {
  const o = ref || {};
  const src = String(o.source || '');
  const srcId = String(o.source_id == null ? '' : o.source_id);

  if (src === 'doc') {
    const id = Number(srcId) || 0;
    if (!id) return { ok: false, error: 'некорректный doc id' };
    try {
      const r = await db.query(
        'SELECT id, original_name, ocr_text, filename FROM documents WHERE id = $1', [id]
      );
      const row = r.rows[0];
      if (!row) return { ok: false, error: 'документа #' + id + ' нет' };
      const text = String(row.ocr_text || '');
      if (!text.trim()) {
        return {
          ok: false,
          emptyText: true,
          name: String(row.original_name || row.filename || ''),
          error: 'у документа нет распознанного текста — смотри страницы картинками'
        };
      }
      return { ok: true, text, name: String(row.original_name || row.filename || '') };
    } catch (e) {
      return { ok: false, error: String(e.message || '').slice(0, 160) };
    }
  }

  if (src === 'agent_file' || src === 'chat_upload') {
    // source_id — путь внутри agent_files (для chat_upload он включает папку
    // chat/{conv}); собираем абсолютный и проверяем containment.
    const rel = srcId.replace(/^\/+/, '');
    const abs = path.resolve(AGENT_FILES_ROOT, rel);
    if (abs !== AGENT_FILES_ROOT && !abs.startsWith(AGENT_FILES_ROOT + path.sep)) {
      return { ok: false, error: 'путь выходит за рабочую папку' };
    }
    if (!fs.existsSync(abs)) return { ok: false, error: 'файла нет на диске' };
    try {
      const { extractFile } = require('./attachment-text');
      const res = await extractFile(abs, path.basename(abs), null);
      if (!res || !res.ok) {
        return { ok: false, emptyText: true, error: (res && res.error) || 'текст не извлечён' };
      }
      return { ok: true, text: String(res.text || ''), abs, name: String(o.name || path.basename(abs)) };
    } catch (e) {
      return { ok: false, error: String(e.message || '').slice(0, 160) };
    }
  }

  return { ok: false, error: 'неизвестный источник «' + src + '»' };
}

/**
 * Обновить счётчик символов и статус после разбора.
 * @param {object} db
 * @param {number} id
 * @param {{chars?:number, status?:string, errorText?:string}} patch
 */
async function touchFile(db, id, patch) {
  const o = patch || {};
  const fileId = Number(id) || 0;
  if (!fileId || !(await hasTable(db))) return false;
  try {
    await db.query(
      `UPDATE mimir_chat_files
          SET chars = COALESCE($2, chars),
              status = COALESCE($3, status),
              error_text = $4,
              updated_at = NOW()
        WHERE id = $1`,
      [fileId, o.chars == null ? null : Number(o.chars),
        o.status == null ? null : String(o.status),
        o.errorText == null ? null : String(o.errorText).slice(0, 500)]
    );
    return true;
  } catch (_) { return false; }
}

module.exports = {
  AGENT_FILES_ROOT,
  MAP_BUDGET_CHARS,
  MAP_HEAD_CHARS,
  hasTable,
  resetTableCache,
  sha256,
  safeFileName,
  chatUploadPath,
  storeUpload,
  linkExisting,
  listFiles,
  buildFilesMap,
  readSourceText,
  touchFile
};

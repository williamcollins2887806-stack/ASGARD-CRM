'use strict';
/**
 * mimir-memory.js — личная память Мимира между чатами (D-580, WP7).
 *
 * Хранит устойчивые предпочтения/правила/факты пользователя (scope 'user')
 * и проектные заметки объекта (scope 'object:<root>'), плюс личные инструкции
 * и тумблер «использовать память».
 *
 * Принципы:
 *  - память у каждого пользователя своя (все запросы фильтруются по user_id);
 *  - секреты (пароли/токены/ключи/JWT/паспорт) НЕ сохраняются;
 *  - лимит 60 активных фактов на пользователя, при переполнении старые/редко
 *    используемые уходят в archive (не удаляются сразу);
 *  - ошибки таблицы (42P01) не валят чат — память просто не подмешивается.
 */
const MAX_FACTS = 60;
const MAX_BLOCK_CHARS = 2000;
const MAX_TEXT = 600;
const DECAY_DAYS = 180;

/** Признаки секрета — такую строку не сохраняем. */
const SECRET_RE = /(?:password|passwd|парол\w*|токен|token|api[_-]?key|секрет\w*\s*ключ|sk-[A-Za-z0-9]{10,}|Bearer\s+[A-Za-z0-9._-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.|паспорт\w*\s*(?:серия|номер|\d{4}))/iu;

/** Разовые числа/статусы конкретного тендера — не для личной памяти. */
const EPHEMERAL_RE = /(?:тендер\w*\s*#?\d+|сумм\w*\s*\d[\d\s]*\s*(?:₽|руб)|статус\w*\s*[:\-]?\s*(?:подал|выигр|проигр|отмен))/iu;

function normText(s) {
  return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function hasSecret(text) { return SECRET_RE.test(String(text || '')); }

function isEphemeral(text) {
  const t = String(text || '');
  return EPHEMERAL_RE.test(t) && !/(?:всегда|никогда|предпочита|люблю|не люблю|прошу|отвечай|указывай)/iu.test(t);
}

function cleanText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
}

function validKind(k) {
  const s = String(k || 'fact').toLowerCase();
  return ['preference', 'rule', 'fact'].includes(s) ? s : 'fact';
}

function scopeFor(userId, scope) {
  const s = String(scope || 'user').trim();
  if (s === 'object' || s.startsWith('object:')) return s.startsWith('object:') ? s : 'object';
  return 'user';
}

async function audit(db, userId, action, memoryId, before, after) {
  try {
    await db.query(
      `INSERT INTO mimir_memory_audit (user_id, action, memory_id, before, after)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb)`,
      [Number(userId) || 0, String(action).slice(0, 40), memoryId || null,
        before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null]
    );
  } catch (_) { /* аудит не валит операцию */ }
}

/** Настройки пользователя: инструкции + memory_enabled. */
async function getSettings(db, userId) {
  const uid = Number(userId) || 0;
  if (!uid) return { instructions: '', memory_enabled: true };
  try {
    const r = await db.query(
      `SELECT instructions, memory_enabled FROM mimir_user_instructions WHERE user_id = $1`, [uid]
    );
    const row = r.rows && r.rows[0];
    return {
      instructions: row ? String(row.instructions || '') : '',
      memory_enabled: row ? row.memory_enabled !== false : true,
    };
  } catch (e) {
    if (String(e.code || '') === '42P01') return { instructions: '', memory_enabled: true };
    throw e;
  }
}

async function setInstructions(db, userId, instructions) {
  const uid = Number(userId) || 0;
  if (!uid) return { ok: false, error: 'нужен пользователь' };
  const ins = String(instructions || '').slice(0, 4000);
  await db.query(
    `INSERT INTO mimir_user_instructions (user_id, instructions, updated_at)
     VALUES ($1,$2,NOW())
     ON CONFLICT (user_id) DO UPDATE SET instructions = EXCLUDED.instructions, updated_at = NOW()`,
    [uid, ins]
  );
  await audit(db, uid, 'instructions', null, null, { instructions: ins.slice(0, 200) });
  return { ok: true, instructions: ins };
}

async function setEnabled(db, userId, enabled) {
  const uid = Number(userId) || 0;
  if (!uid) return { ok: false, error: 'нужен пользователь' };
  await db.query(
    `INSERT INTO mimir_user_instructions (user_id, memory_enabled, updated_at)
     VALUES ($1,$2,NOW())
     ON CONFLICT (user_id) DO UPDATE SET memory_enabled = EXCLUDED.memory_enabled, updated_at = NOW()`,
    [uid, !!enabled]
  );
  await audit(db, uid, 'enabled', null, null, { memory_enabled: !!enabled });
  return { ok: true, memory_enabled: !!enabled };
}

/**
 * Сохранить/обновить факт. Дедуп по нормализованному смыслу (ILIKE/норм).
 * @returns {{ok:boolean, id?:number, duplicate?:boolean, error?:string}}
 */
async function remember(db, userId, { text, kind, scopeKey, sourceMessageId, confidence, pinned } = {}) {
  const uid = Number(userId) || 0;
  if (!uid) return { ok: false, error: 'нужен пользователь' };
  const raw = cleanText(text);
  if (raw.length < 3) return { ok: false, error: 'слишком короткий факт' };
  if (hasSecret(raw)) return { ok: false, error: 'секрет не сохраняется в память' };
  const scope = String(scopeKey || 'user').slice(0, 120) || 'user';
  // Разовые данные объекта не пишем в ЛИЧНУЮ память (защита от утечки
  // цифр тендера 2272 в другой чат).
  if (scope === 'user' && isEphemeral(raw)) {
    return { ok: false, error: 'разовые цифры/статусы не сохраняются в личную память' };
  }
  try {
    const settings = await getSettings(db, uid);
    if (settings.memory_enabled === false) return { ok: false, error: 'память выключена пользователем' };
    const norm = normText(raw);
    const existing = await db.query(
      `SELECT id, text FROM mimir_user_memory
        WHERE user_id = $1 AND scope_key = $2 AND archived_at IS NULL`, [uid, scope]
    );
    const dup = (existing.rows || []).find((r) => normText(r.text) === norm);
    if (dup) {
      await db.query(
        `UPDATE mimir_user_memory SET updated_at = NOW(), last_used_at = NOW(),
                confidence = GREATEST(confidence, $3) WHERE id = $1`,
        [dup.id, uid, Number(confidence) || 0.8]
      );
      return { ok: true, id: Number(dup.id), duplicate: true };
    }
    // Лимит: при переполнении архивируем самые старые/реже используемые.
    const cnt = await db.query(
      `SELECT count(*)::int AS n FROM mimir_user_memory
        WHERE user_id = $1 AND archived_at IS NULL`, [uid]
    );
    const n = Number((cnt.rows[0] && cnt.rows[0].n) || 0);
    if (n >= MAX_FACTS) {
      await db.query(
        `UPDATE mimir_user_memory SET archived_at = NOW()
          WHERE id IN (
            SELECT id FROM mimir_user_memory
             WHERE user_id = $1 AND archived_at IS NULL AND pinned = false
             ORDER BY COALESCE(last_used_at, updated_at) ASC, id ASC
             LIMIT $2)`,
        [uid, Math.max(1, n - MAX_FACTS + 1)]
      );
    }
    const ins = await db.query(
      `INSERT INTO mimir_user_memory
         (user_id, scope_key, kind, text, confidence, pinned, source_message_id, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),NOW())
       RETURNING id`,
      [uid, scope, validKind(kind), raw, Number(confidence) || 0.8, !!pinned, sourceMessageId || null]
    );
    const id = Number(ins.rows[0].id);
    await audit(db, uid, 'remember', id, null, { text: raw, kind: validKind(kind), scope_key: scope });
    return { ok: true, id };
  } catch (e) {
    if (String(e.code || '') === '42P01') return { ok: false, error: 'таблица памяти не применена (V581)' };
    return { ok: false, error: e.message || 'ошибка записи памяти' };
  }
}

async function list(db, userId, { includeArchived = false } = {}) {
  const uid = Number(userId) || 0;
  if (!uid) return [];
  try {
    const r = await db.query(
      `SELECT id, scope_key, kind, text, tags, confidence, pinned,
              source_message_id, created_at, updated_at, last_used_at, archived_at
         FROM mimir_user_memory
        WHERE user_id = $1 ${includeArchived ? '' : 'AND archived_at IS NULL'}
        ORDER BY pinned DESC, COALESCE(last_used_at, updated_at) DESC, id DESC
        LIMIT 200`, [uid]
    );
    return r.rows || [];
  } catch (e) {
    if (String(e.code || '') === '42P01') return [];
    throw e;
  }
}

async function recall(db, userId, query, { scopeKey } = {}) {
  const uid = Number(userId) || 0;
  if (!uid) return [];
  const q = String(query || '').trim().toLowerCase();
  try {
    const rows = await list(db, userId);
    const scoped = scopeKey ? rows.filter((r) => r.scope_key === scopeKey || r.scope_key === 'user') : rows;
    if (!q) return scoped.slice(0, 20);
    const words = q.split(/\s+/).filter((w) => w.length >= 3);
    const hit = scoped.filter((r) => {
      const t = normText(r.text);
      return words.length ? words.some((w) => t.includes(normText(w))) : t.includes(normText(q));
    });
    return hit.slice(0, 20);
  } catch (_) { return []; }
}

async function update(db, userId, id, patch) {
  const uid = Number(userId) || 0; const mid = Number(id) || 0;
  if (!uid || !mid) return { ok: false, error: 'нужны user и id' };
  try {
    const cur = (await db.query(
      `SELECT id, text, kind, pinned, confidence FROM mimir_user_memory WHERE id = $1 AND user_id = $2`, [mid, uid]
    )).rows[0];
    if (!cur) return { ok: false, notFound: true, error: 'записи нет' };
    const sets = []; const vals = [];
    if (patch && patch.text != null) {
      const t = cleanText(patch.text);
      if (t.length < 3) return { ok: false, error: 'слишком короткий факт' };
      if (hasSecret(t)) return { ok: false, error: 'секрет не сохраняется в память' };
      vals.push(t); sets.push('text = $' + vals.length);
    }
    if (patch && patch.kind != null) { vals.push(validKind(patch.kind)); sets.push('kind = $' + vals.length); }
    if (patch && patch.pinned != null) { vals.push(!!patch.pinned); sets.push('pinned = $' + vals.length); }
    if (patch && patch.confidence != null) { vals.push(Number(patch.confidence)); sets.push('confidence = $' + vals.length); }
    if (!sets.length) return { ok: true, unchanged: true };
    sets.push('updated_at = NOW()');
    vals.push(mid); vals.push(uid);
    await db.query(`UPDATE mimir_user_memory SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND user_id = $${vals.length}`, vals);
    await audit(db, uid, 'update', mid, { text: cur.text, kind: cur.kind }, patch || {});
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message || 'ошибка обновления' }; }
}

async function forget(db, userId, id) {
  const uid = Number(userId) || 0; const mid = Number(id) || 0;
  if (!uid || !mid) return { ok: false, error: 'нужны user и id' };
  try {
    const cur = (await db.query(
      `SELECT id, text FROM mimir_user_memory WHERE id = $1 AND user_id = $2`, [mid, uid]
    )).rows[0];
    if (!cur) return { ok: false, notFound: true, error: 'записи нет' };
    await db.query(`DELETE FROM mimir_user_memory WHERE id = $1 AND user_id = $2`, [mid, uid]);
    await audit(db, uid, 'forget', mid, { text: cur.text }, null);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message || 'ошибка удаления' }; }
}

/** Удалить всю память пользователя (GDPR-подобно). */
async function forgetAll(db, userId) {
  const uid = Number(userId) || 0;
  if (!uid) return { ok: false, error: 'нужен пользователь' };
  try {
    const r = await db.query(`DELETE FROM mimir_user_memory WHERE user_id = $1`, [uid]);
    await audit(db, uid, 'forget_all', null, null, { count: r.rowCount || 0 });
    return { ok: true, deleted: r.rowCount || 0 };
  } catch (e) { return { ok: false, error: e.message || 'ошибка очистки' }; }
}

/** Экспорт всей памяти (JSON). */
async function exportAll(db, userId) {
  const settings = await getSettings(db, userId);
  const rows = await list(db, userId, { includeArchived: true });
  return { version: 1, exported_at: new Date().toISOString(), settings, memories: rows };
}

/** Импорт (с валидацией и лимитами). */
async function importAll(db, userId, data) {
  const uid = Number(userId) || 0;
  if (!uid) return { ok: false, error: 'нужен пользователь' };
  const arr = Array.isArray(data && data.memories) ? data.memories.slice(0, 200) : [];
  let added = 0; let skipped = 0;
  for (const m of arr) {
    const r = await remember(db, uid, {
      text: m && m.text, kind: m && m.kind, scopeKey: m && m.scope_key, pinned: m && m.pinned,
    });
    if (r.ok) added++; else skipped++;
  }
  if (data && data.settings && typeof data.settings.instructions === 'string') {
    await setInstructions(db, uid, data.settings.instructions);
  }
  return { ok: true, added, skipped };
}

/**
 * Блок для system prompt: инструкции + топ фактов (≤2000 символов).
 * Уважает memory_enabled. Ошибки таблицы не валят чат.
 */
async function loadMemoryBlock(db, userId, { objectKey } = {}) {
  const uid = Number(userId) || 0;
  if (!uid) return '';
  try {
    const settings = await getSettings(db, uid);
    if (settings.memory_enabled === false) return '';
    const rows = await list(db, uid);
    if (!rows.length && !settings.instructions) return '';
    const objScope = objectKey ? 'object:' + String(objectKey) : null;
    // Личные факты + заметки текущего объекта. Чужие объектные не подмешиваем.
    const relevant = rows.filter((r) => r.scope_key === 'user' || (objScope && r.scope_key === objScope));
    const lines = [];
    lines.push('## ПАМЯТЬ ПОЛЬЗОВАТЕЛЯ');
    if (settings.instructions) {
      lines.push('Личные инструкции (приоритет выше фактов):');
      lines.push(String(settings.instructions).slice(0, 800));
    }
    const facts = relevant.slice(0, 40);
    if (facts.length) {
      lines.push('Устойчивые факты и предпочтения (помни их, применяй, не переспрашивай):');
      let chars = lines.join('\n').length;
      for (const f of facts) {
        const line = '- [' + f.kind + '] ' + String(f.text).slice(0, 200);
        if (chars + line.length > MAX_BLOCK_CHARS) break;
        lines.push(line);
        chars += line.length + 1;
      }
    }
    lines.push('Если РП просит «запомни…» — сохрани через remember; «забудь…» — через forget. Разовые цифры и статусы в память не пиши.');
    // Обновляем last_used_at у использованных фактов (best-effort).
    try {
      const ids = facts.map((f) => Number(f.id)).filter(Boolean).slice(0, 40);
      if (ids.length) {
        await db.query(`UPDATE mimir_user_memory SET last_used_at = NOW() WHERE id = ANY($1::bigint[])`, [ids]);
      }
    } catch (_) { /* не критично */ }
    return lines.join('\n');
  } catch (e) {
    if (String(e.code || '') === '42P01') return '';
    return '';
  }
}

/**
 * Фоновое извлечение фактов после хода (0–3 устойчивых факта, дешёвая модель).
 * Не блокирует ответ; при ошибке только warn. Возвращает {saved:[], ids:[]}.
 */
async function extractFactsAfterTurn(db, { userId, userText, assistantText, log, complete, model } = {}) {
  const uid = Number(userId) || 0;
  if (!uid) return { saved: [] };
  try {
    const settings = await getSettings(db, uid);
    if (settings.memory_enabled === false) return { saved: [] };
    const u = String(userText || '').trim();
    if (u.length < 12) return { saved: [] };
    const ai = typeof complete === 'function' ? complete : null;
    if (!ai) return { saved: [] };
    const prompt = 'Извлеки 0–3 УСТОЙЧИВЫХ факта/предпочтения/правила ПОЛЬЗОВАТЕЛЯ из его сообщения (не цифры/статусы тендеров, не секреты). '
      + 'Верни строго JSON-массив объектов [{"text":"...","kind":"preference|rule|fact"}]. Если устойчивых фактов нет — верни [].\n\n'
      + 'Сообщение пользователя: ' + u.slice(0, 1500);
    let out = '';
    try {
      const r = await ai({ messages: [{ role: 'user', content: prompt }], model: model || undefined, maxTokens: 300, temperature: 0.1 });
      out = typeof r === 'string' ? r : (r && (r.text || r.content)) || '';
    } catch (e) {
      log && log.warn && log.warn({ err: e.message }, '[mimir-memory] extract complete failed');
      return { saved: [] };
    }
    let arr = [];
    try {
      const m = String(out).match(/\[[\s\S]*\]/);
      arr = m ? JSON.parse(m[0]) : [];
    } catch (_) { arr = []; }
    if (!Array.isArray(arr)) arr = [];
    const saved = [];
    for (const item of arr.slice(0, 3)) {
      const text = item && (typeof item === 'string' ? item : item.text);
      if (!text) continue;
      const r = await remember(db, uid, { text, kind: item && item.kind, scopeKey: 'user', confidence: 0.75 });
      if (r.ok) saved.push({ id: r.id, text: cleanText(text), duplicate: !!r.duplicate });
    }
    void assistantText;
    return { saved };
  } catch (e) {
    if (String(e.code || '') !== '42P01') log && log.warn && log.warn({ err: e.message }, '[mimir-memory] extract');
    return { saved: [] };
  }
}

/**
 * Синтез/устаревание: архивировать факты, не использованные >180 дней
 * (кроме закреплённых), и вернуть сводку. Запускается cron/вручную.
 */
async function synthesize(db, userId) {
  const uid = Number(userId) || 0;
  if (!uid) return { ok: false, error: 'нужен пользователь' };
  try {
    const r = await db.query(
      `UPDATE mimir_user_memory SET archived_at = NOW()
        WHERE user_id = $1 AND archived_at IS NULL AND pinned = false
          AND COALESCE(last_used_at, updated_at) < NOW() - ($2::int * INTERVAL '1 day')`,
      [uid, DECAY_DAYS]
    );
    const archived = r.rowCount || 0;
    if (archived > 0) await audit(db, uid, 'archive_stale', null, null, { archived });
    return { ok: true, archived };
  } catch (e) { return { ok: false, error: e.message || 'ошибка синтеза' }; }
}

async function getAudit(db, userId, limit) {
  const uid = Number(userId) || 0;
  if (!uid) return [];
  try {
    const r = await db.query(
      `SELECT id, action, memory_id, before, after, at FROM mimir_memory_audit
        WHERE user_id = $1 ORDER BY at DESC LIMIT $2`, [uid, Math.min(200, Number(limit) || 50)]
    );
    return r.rows || [];
  } catch (_) { return []; }
}

module.exports = {
  MAX_FACTS, MAX_BLOCK_CHARS, DECAY_DAYS,
  hasSecret, isEphemeral, normText, cleanText,
  getSettings, setInstructions, setEnabled,
  remember, list, recall, update, forget, forgetAll, exportAll, importAll,
  loadMemoryBlock, extractFactsAfterTurn, synthesize, getAudit,
};

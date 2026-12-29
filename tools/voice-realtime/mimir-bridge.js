'use strict';
/**
 * Мост «голосовой агент → Мимир» для сценария free call.
 *
 * Голосовая модель (Yandex Realtime) не ходит в БД сама: она вызывает
 * инструмент `ask_mimir`, а этот модуль:
 *   1) находит пользователя-собеседника (по умолчанию DIRECTOR_LOGIN из env);
 *   2) открывает (или переиспользует) голосовую беседу в mimir_conversations;
 *   3) запускает существующий цикл мозга Мимира `mimir-brain.runVoiceTurn`
 *      со ВСЕМИ его инструментами (поиск по CRM, query_data, web_search, …);
 *   4) возвращает короткий текстовый ответ для озвучки.
 *
 * Write-инструменты Мимира в голосовом режиме не исполняются — это уже
 * зашито в mimir-brain (VOICE_BLOCKED_WRITE = WRITE_TOOLS).
 *
 * Модуль живёт на стороне демона (tools/voice-realtime) и требует, чтобы
 * рядом был src/ (ASGARD_ROOT). В локальных тестах можно передать
 * подменённый `runner` — тогда ни БД, ни сеть не нужны.
 */

let _dbMod = null;
let _deps = null;

function rootDir() {
  // tools/voice-realtime/mimir-bridge.js → корень репозитория
  const path = require('path');
  const envRoot = process.env.ASGARD_ROOT;
  if (envRoot) return envRoot;
  return path.resolve(__dirname, '..', '..');
}

function loadDeps() {
  if (_deps) return _deps;
  const path = require('path');
  const root = rootDir();
  const req = (rel) => require(path.join(root, rel));
  // db.js при импорте требует DB_PASSWORD и создаёт пул. В тестах без БД
  // этот путь не нужен: runner подменяется.
  _deps = {
    get db() { return req('src/services/db.js'); },
    get brain() { return req('src/services/mimir-brain.js'); },
    get access() { return req('src/services/mimir-access.js'); },
  };
  return _deps;
}

function envLogin() {
  return String(process.env.VOICE_REALTIME_MIMIR_LOGIN || process.env.VOICE_REALTIME_DIRECTOR_LOGIN || 'go').trim();
}

function normQuestion(q) {
  return String(q || '').replace(/\s+/g, ' ').trim().slice(0, 600);
}

function cleanForVoice(text) {
  let s = String(text || '');
  // Ошибки поиска приходят в квадратных скобках — не читаем их голосом как факт.
  if (/^\s*\[/.test(s)) return '';
  // Markdown, списки и JSON не читаются голосом.
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  s = s.replace(/[*_`>#]+/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > 900) {
    const cut = s.slice(0, 900);
    const dot = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    s = dot > 300 ? cut.slice(0, dot + 1) : cut + '…';
  }
  return s;
}

/** Найти пользователя-собеседника по login. Возвращает объект user или null. */
async function resolveSpeakerUser(db, login = envLogin()) {
  const { rows } = await db.query(
    `SELECT id, login, name, email, phone, role, is_active FROM users WHERE login = $1 LIMIT 1`,
    [String(login || '').trim()]
  );
  const u = rows[0] || null;
  if (!u || u.is_active === false) return null;
  return { id: u.id, login: u.login, name: u.name || u.login, full_name: u.name || u.login,
    email: u.email || null, phone: u.phone || null, role: u.role };
}

/** Получить/создать беговую беседу для голосового звонка. */
async function ensureConversation(db, userId) {
  try {
    const found = await db.query(
      `SELECT id FROM mimir_conversations
        WHERE user_id = $1 AND metadata->>'kind' = 'voice_call'
        ORDER BY id DESC LIMIT 1`, [userId]);
    if (found.rows[0]) return found.rows[0].id;
    const ins = await db.query(
      `INSERT INTO mimir_conversations (user_id, title, metadata, created_at, updated_at)
       VALUES ($1, 'Голосовой звонок другу', '{"kind":"voice_call"}'::jsonb, NOW(), NOW())
       RETURNING id`, [userId]);
    return ins.rows[0].id;
  } catch (_) {
    // миграция metadata могла не применяться — пробуем без metadata
    try {
      const ins = await db.query(
        `INSERT INTO mimir_conversations (user_id, title, created_at, updated_at)
         VALUES ($1, 'Голосовой звонок другу', NOW(), NOW()) RETURNING id`, [userId]);
      return ins.rows[0].id;
    } catch (_) { return null; }
  }
}

/**
 * @param {string} question
 * @param {{db?:object,user?:object,conversationId?:number,log?:object,runner?:Function,history?:Array}} opts
 * @returns {Promise<{ok:boolean,answer:string,question:string,error?:string}>}
 */
async function askMimir(question, opts = {}) {
  let q = normQuestion(question);
  if (!q) return { ok: false, answer: '', question: '', error: 'пустой вопрос' };
  // Контекст от голосового сценария (HR): кто спрашивает, о каком объекте речь.
  const ctx = opts.context && typeof opts.context === 'object' ? opts.context : null;
  if (ctx && ctx.object) {
    const head = `Контекст: ${ctx.object}${ctx.work_id ? ' (работа #' + ctx.work_id + ')' : ''}. Собеседник: ${ctx.speaker || 'пользователь'}, ${ctx.listener || ''}. Вопрос: `;
    if (!q.startsWith('Контекст:')) q = head + q;
  }
  const finalQuestion = q;
  // Тестовый/офлайн-режим: свой runner (без БД и сети).
  if (typeof opts.runner === 'function') {
    const r = await opts.runner({ question: q, log: opts.log, user: opts.user, conversationId: opts.conversationId });
    const text = cleanForVoice(r && (r.answer || r.text || r.error) || '');
    return { ok: !!(r && r.ok !== false && text), answer: text || 'Не нашёл, что ответить.', question: q };
  }
  if (process.env.VOICE_REALTIME_OFFLINE === '1') {
    return { ok: false, answer: 'Сейчас не могу посмотреть — связи нет.', question: q, error: 'offline' };
  }
  const deps = loadDeps();
  const db = opts.db || deps.db;
  // По умолчанию — настоящий мозг Мимира. MIMIR_BRAIN_PATH — только для тестов.
  const brain = process.env.MIMIR_BRAIN_PATH ? require(process.env.MIMIR_BRAIN_PATH) : deps.brain;
  const user = opts.user || (await resolveSpeakerUser(db, envLogin()));
  if (!user) return { ok: false, answer: 'Не смог найти ответ, извини.', question: q, error: 'no_speaker_user' };
  let conversationId = opts.conversationId;
  if (!conversationId) conversationId = await ensureConversation(db, user.id);
  try {
    const result = await brain.runVoiceTurn({
      db, user, conversationId, log: opts.log || null, question: q,
      voicePersona: ctx && ctx.speaker ? { agent: String(ctx.speaker), listener: String(ctx.listener || '') } : undefined,
    });
    const text = cleanForVoice(result && result.answer || '');
    // Голосовой канон (как в Олав Лайв): термины/личность/латиница — до озвучки.
    let safe = text;
    try {
      const path = require('path');
      const vl = require(path.join(rootDir(), 'src/services/mimir-voice-lint.js'));
      if (vl && typeof vl.sanitizeVoiceText === 'function') safe = vl.sanitizeVoiceText(text, { numbers: false });
    } catch (_) {}
    safe = cleanForVoice(safe);
    // Мост HR: Мимир не должен отвечать от своего имени «я не человек / на руки не получаю».
    // И Даша не говорит «уточню / гляну» — только факт или нейтральный отказ.
    const fromSelf = /я\s+не\s+(?:человек|работник|сотрудник)|на\s+руки\s+не\s+получа|мне\s+не\s+платили|своей\s+зарплаты\s+у\s+меня\s+нет|не\s+расслышал[^.]*связь\s+дрогнула/i.test(safe);
    if (fromSelf) {
      const fallback = `По ${ctx && ctx.object ? ctx.object : 'этому объекту'} таких данных нет.`;
      return { ok: true, answer: fallback, question: finalQuestion, from_self_filtered: true };
    }
    return { ok: !!safe, answer: safe || 'Не нашёл, что ответить.', question: finalQuestion };
  } catch (e) {
    if (opts.log && opts.log.warn) opts.log.warn({ err: e && e.message }, '[mimir-bridge] runVoiceTurn');
    return { ok: false, answer: 'Не получилось. Извини.', question: q, error: e && e.message };
  }
}

/** Простой веб-поиск через провайдера CRM (ai-provider.executeWebSearch). */
async function webSearch(query, opts = {}) {
  const q = normQuestion(query);
  if (!q) return { ok: false, answer: '', error: 'пустой запрос' };
  if (typeof opts.runner === 'function') {
    const r = await opts.runner({ query: q, log: opts.log });
    const text = cleanForVoice(r && (r.answer || r.text) || '');
    return { ok: !!text, answer: text || 'Ничего не нашёл.', query: q };
  }
  if (process.env.VOICE_REALTIME_OFFLINE === '1') {
    return { ok: false, answer: 'Сейчас не могу поискать — связи нет.', query: q, error: 'offline' };
  }
  try {
    const path = require('path');
    const aiProvider = require(path.join(rootDir(), 'src/services/ai-provider.js'));
    const text = cleanForVoice(await aiProvider.executeWebSearch(q, { maxResults: 5 }));
    return { ok: !!text, answer: text || 'Ничего не нашёл.', query: q };
  } catch (e) {
    if (opts.log && opts.log.warn) opts.log.warn({ err: e && e.message }, '[mimir-bridge] webSearch');
    return { ok: false, answer: 'Не получилось поискать, извини.', query: q, error: e && e.message };
  }
}

module.exports = { askMimir, webSearch, resolveSpeakerUser, ensureConversation, cleanForVoice, envLogin };

'use strict';

/**
 * LLM Balance Watch Cron — сторож казны роутера ИИ.
 *
 * ── Зачем ────────────────────────────────────────────────────────────────
 * 03.12.2026 Денис (conv 1249, #2231) получил обрыв разбора на середине:
 * на балансе RouterAI осталось −0,58 ₽. Узнали об этом из переписки, а не из
 * мониторинга: провайдер отдаёт 402 только в момент вызова, отдельного
 * эндпоинта баланса у роутера нет.
 *
 * Поэтому баланс проверяем самым дешёвым chat-вызовом (`max_tokens: 1`).
 * С резервом PlusVibe: probe primary → при пустоте sticky backup; probe backup
 * когда уже на резерве; при живом primary — restore.
 *
 * Состояние в settings.llm_balance_watch:
 *   { last_check_at, last_status, last_http, empty_since, notified_at,
 *     consecutive_failures, gateway, backup_status, both_empty_notified_at }
 */

const cron = require('node-cron');
const {
  PLUSVIBE_CHAT_URL,
  toPlusVibeModelId,
  MODEL_DEFAULT,
} = require('./ai-models');

let _task = null;
let _initialTimer = null;
let _notify = null;

const SETTINGS_KEY = 'llm_balance_watch';
const PROBE_TIMEOUT_MS = 20000;
const SCHEDULE = '0 */2 * * *';       // каждые 2 часа
const INITIAL_DELAY_MS = 45000;       // первая проверка после старта

/** Кому писать: те, кто может пополнить казну. */
const RECIPIENT_ROLES = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];

async function _loadState(db) {
  try {
    const r = await db.query('SELECT value_json FROM settings WHERE key = $1', [SETTINGS_KEY]);
    if (!r.rows[0]) return {};
    try { return JSON.parse(r.rows[0].value_json) || {}; } catch (_) { return {}; }
  } catch (_) { return {}; }
}

async function _saveState(db, state) {
  await db.query(`
    INSERT INTO settings (key, value_json, updated_at)
    VALUES ($1, $2, NOW())
    ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()
  `, [SETTINGS_KEY, JSON.stringify(state)]);
}

/**
 * Достать primary + backup из settings.ai_config.
 */
async function _loadAiConfig(db) {
  try {
    const r = await db.query("SELECT value_json FROM settings WHERE key = 'ai_config'");
    if (!r.rows[0]) return null;
    let cfg;
    try { cfg = JSON.parse(r.rows[0].value_json); } catch (_) { return null; }
    if (cfg && cfg.value_json) {
      try { cfg = JSON.parse(cfg.value_json); } catch (_) { /* уже объект */ }
    }
    const chatUrl = cfg.openai_url
      || process.env.OPENAI_URL
      || 'https://routerai.ru/api/v1/chat/completions';
    const model = cfg.openai_model || 'deepseek/deepseek-v4.1-flash-1214';
    const backupUrl = cfg.backup_openai_url
      || process.env.AI_BACKUP_URL
      || PLUSVIBE_CHAT_URL;
    const backupKey = cfg.backup_openai_api_key
      || process.env.AI_BACKUP_API_KEY
      || process.env.PLUSVIBE_CHAT_API_KEY
      || '';
    return {
      chatUrl,
      apiKey: cfg.openai_api_key || process.env.OPENAI_API_KEY || '',
      model,
      backupChatUrl: backupUrl,
      backupApiKey: backupKey,
      backupModel: toPlusVibeModelId(model || MODEL_DEFAULT),
    };
  } catch (_) { return null; }
}

/** Пустая казна? Признак — 402 или текст про средства (как в ai-provider). */
function isTreasuryEmpty(status, bodyText) {
  const t = String(bodyText || '');
  if (Number(status) === 402) return true;
  return /недостаточно средств|insufficient.*(funds|balance|credit|quota)|пополните сч[её]т|no.?credit|payment required/i.test(t);
}

/**
 * Один дешёвый вызов модели.
 * @returns {{ok:boolean, status:number, empty:boolean, error:string|null}}
 */
async function probeChat(cfg, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  if (!cfg || !cfg.chatUrl || !cfg.apiKey) {
    return { ok: false, status: 0, empty: false, error: 'no_config' };
  }
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const resp = await doFetch(cfg.chatUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + cfg.apiKey
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        temperature: 0
      }),
      signal: controller.signal
    });
    clearTimeout(t);
    if (resp.ok) return { ok: true, status: resp.status, empty: false, error: null };
    const txt = await resp.text().catch(() => '');
    const empty = isTreasuryEmpty(resp.status, txt);
    return {
      ok: false,
      status: resp.status,
      empty,
      error: txt.slice(0, 300) || ('HTTP ' + resp.status)
    };
  } catch (e) {
    clearTimeout(t);
    return { ok: false, status: 0, empty: false, error: e.message || 'network' };
  }
}

/**
 * Получатели писем о казне — роли, которые могут пополнить счёт.
 * D-588: до 25.12 запрос был `COALESCE(full_name, fio, name, login)` — колонки
 * `full_name`/`fio` в таблице users НЕ существуют, запрос молча падал (`.catch`),
 * и уведомления «Казна пуста» уходили в пустоту (notified_users=0). Теперь
 * запрашиваем только реально существующие колонки (`name`, `login`).
 */
async function _recipients(db) {
  const r = await db.query(
    `SELECT id, COALESCE(name, login, 'ID ' || id) AS name
       FROM users
      WHERE is_active = true AND role = ANY($1::text[])`,
    [RECIPIENT_ROLES]
  ).catch(() => ({ rows: [] }));
  return r.rows;
}

async function _notifyMany(db, log, title, message) {
  if (!_notify) return 0;
  const people = await _recipients(db);
  let sent = 0;
  for (const u of people) {
    try {
      await _notify.createNotification(db, {
        user_id: u.id,
        title,
        message,
        type: 'ai_provider',
        link: '#/settings/ai'
      });
      sent += 1;
    } catch (e) {
      log && log.warn && log.warn('[llm-balance] notify fail u=' + u.id + ': ' + e.message);
    }
  }
  return sent;
}

async function _notifyEmpty(db, log, probe) {
  return _notifyMany(
    db,
    log,
    'Казна ИИ пуста — переходим на резерв',
    'Баланс RouterAI исчерпан (HTTP ' + (probe.status || '—') + '). '
      + 'CRM переключается на резервный ключ PlusVibe. Пополните основной счёт, когда сможете.'
  );
}

async function _notifyBothEmpty(db, log, probe) {
  return _notifyMany(
    db,
    log,
    'Казна совсем пуста',
    'Нет манет ни на основном, ни на резервном ключе ИИ (HTTP '
      + (probe && probe.status || '—') + '). Мимир и разборы не смогут отвечать, пока не пополните счёт.'
  );
}

async function _notifyOnBackup(db, log) {
  return _notifyMany(
    db,
    log,
    'ИИ работает с резерва',
    'Основная казна RouterAI пуста. Запросы идут через PlusVibe, пока основной ключ не оживёт.'
  );
}

/**
 * Один проход. Возвращает новое состояние.
 * @param {object} db
 * @param {object} log
 * @param {Function} [fetchImpl] — подмена fetch в тестах
 */
async function runCheck(db, log, fetchImpl) {
  const now = new Date().toISOString();
  const state = await _loadState(db);
  const cfg = await _loadAiConfig(db);

  let aiProvider = null;
  try { aiProvider = require('./ai-provider'); } catch (_) { aiProvider = null; }

  const primaryCfg = cfg && cfg.apiKey ? {
    chatUrl: cfg.chatUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
  } : null;
  const backupCfg = cfg && cfg.backupApiKey ? {
    chatUrl: cfg.backupChatUrl,
    apiKey: cfg.backupApiKey,
    model: cfg.backupModel || toPlusVibeModelId(cfg.model),
  } : null;

  const probe = await probeChat(primaryCfg, fetchImpl);
  let backupProbe = null;

  state.last_check_at = now;
  state.last_http = probe.status;
  state.gateway = 'primary';

  if (!primaryCfg) {
    state.last_status = 'no_config';
    state.consecutive_failures = (state.consecutive_failures || 0) + 1;
  } else if (probe.ok) {
    state.last_status = 'ok';
    state.empty_since = null;
    state.notified_at = null;
    state.both_empty_notified_at = null;
    state.on_backup_notified_at = null;
    state.consecutive_failures = 0;
    state.gateway = 'primary';
    if (aiProvider && aiProvider.restorePrimary) {
      try { await aiProvider.restorePrimary('balance_watch_primary_ok'); } catch (_) { /* ignore */ }
    }
  } else if (probe.empty) {
    state.last_status = 'empty';
    if (!state.empty_since) state.empty_since = now;
    state.consecutive_failures = (state.consecutive_failures || 0) + 1;

    if (backupCfg) {
      if (aiProvider && aiProvider.activateBackup) {
        try { await aiProvider.activateBackup('balance_watch_primary_empty'); } catch (_) { /* ignore */ }
      }
      state.gateway = 'backup';
      backupProbe = await probeChat(backupCfg, fetchImpl);
      state.backup_http = backupProbe.status;
      state.backup_status = backupProbe.ok ? 'ok' : (backupProbe.empty ? 'empty' : 'unavailable');

      if (backupProbe.ok) {
        state.last_status = 'on_backup';
        if (!state.on_backup_notified_at) {
          try {
            const n = await _notifyOnBackup(db, log);
            state.on_backup_notified_at = now;
            state.notified_users = n;
          } catch (e) {
            log && log.warn && log.warn('[llm-balance] notify on_backup: ' + e.message);
          }
        }
      } else if (backupProbe.empty) {
        state.last_status = 'both_empty';
        if (!state.both_empty_notified_at) {
          try {
            const n = await _notifyBothEmpty(db, log, backupProbe);
            state.both_empty_notified_at = now;
            state.notified_at = now;
            state.notified_users = n;
          } catch (e) {
            log && log.warn && log.warn('[llm-balance] notify both_empty: ' + e.message);
          }
        }
      }
    } else if (!state.notified_at) {
      try {
        const n = await _notifyEmpty(db, log, probe);
        state.notified_at = now;
        state.notified_users = n;
      } catch (e) {
        log && log.warn && log.warn('[llm-balance] notify error: ' + e.message);
      }
    }
  } else {
    state.last_status = probe.status === 401 || probe.status === 403 ? 'auth' : 'unavailable';
    state.consecutive_failures = (state.consecutive_failures || 0) + 1;
    // Если уже на sticky backup — всё равно проверим резерв
    if (aiProvider && aiProvider.getActiveGateway && aiProvider.getActiveGateway() === 'backup' && backupCfg) {
      backupProbe = await probeChat(backupCfg, fetchImpl);
      state.backup_http = backupProbe.status;
      state.backup_status = backupProbe.ok ? 'ok' : (backupProbe.empty ? 'empty' : 'unavailable');
      state.gateway = 'backup';
      if (backupProbe.empty && !state.both_empty_notified_at) {
        state.last_status = 'both_empty';
        try {
          const n = await _notifyBothEmpty(db, log, backupProbe);
          state.both_empty_notified_at = now;
          state.notified_users = n;
        } catch (_) { /* ignore */ }
      } else if (backupProbe.ok) {
        state.last_status = 'on_backup';
      }
    }
  }

  try { await _saveState(db, state); } catch (e) {
    log && log.warn && log.warn('[llm-balance] state save failed: ' + e.message);
  }
  log && log.info && log.info(
    '[llm-balance] check → ' + state.last_status
    + ' gateway=' + (state.gateway || 'primary')
    + ' (http=' + (state.last_http || 0) + ', model=' + ((cfg && cfg.model) || '-') + ')'
  );
  return state;
}

function start(db, log) {
  if (_task) return;
  try { _notify = require('./notify'); } catch (_) { _notify = null; }

  _task = cron.schedule(SCHEDULE, () => {
    runCheck(db, log).catch((e) => log && log.warn && log.warn('[llm-balance] ' + e.message));
  }, { timezone: 'Europe/Moscow' });

  _initialTimer = setTimeout(() => {
    runCheck(db, log).catch((e) => log && log.warn && log.warn('[llm-balance] ' + e.message));
  }, INITIAL_DELAY_MS);

  log && log.info && log.info('[llm-balance] Started — probe every 2h (0 */2 * * * MSK), initial in 45s');
}

function stop() {
  if (_task) { try { _task.stop(); } catch (_) {} _task = null; }
  if (_initialTimer) { try { clearTimeout(_initialTimer); } catch (_) {} _initialTimer = null; }
}

module.exports = {
  start,
  stop,
  runCheck,
  probeChat,
  isTreasuryEmpty,
  _loadAiConfig,
  SETTINGS_KEY
};

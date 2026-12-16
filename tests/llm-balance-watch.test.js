#!/usr/bin/env node
'use strict';
/**
 * tests/llm-balance-watch.test.js — сторож казны ИИ.
 *
 * Класс дефекта (03.12.2026, conv 1249): разбор оборвался на середине, потому
 * что на балансе роутера осталось −0,58 ₽. Узнали из переписки, а не от
 * мониторинга. Отдельного эндпоинта баланса у провайдера нет, поэтому сторож
 * делает дешёвый вызов модели и различает три состояния: есть казна, пусто,
 * и «провайдер недоступен» (это НЕ повод кричать «пополните счёт»).
 *
 * Проверки:
 *   W1 402 → состояние empty и ровно одно уведомление;
 *   W2 повторный проход при пустой казне НЕ дублирует уведомление;
 *   W3 200 → состояние ok, тревога сброшена (notified_at = null);
 *   W4 после сброса новая пустота снова уведомляет;
 *   W5 500 / сеть / 401 → unavailable|auth, уведомления нет;
 *   W6 нет ai_config → no_config, уведомления нет;
 *   W7 текст «Insufficient balance» при 400 тоже распознаётся как пусто;
 *   W8 состояние пишется в settings.llm_balance_watch.
 *
 * Usage: node tests/llm-balance-watch.test.js
 */
const assert = require('assert');
const path = require('path');

const modPath = path.join(__dirname, '..', 'src', 'services', 'llm-balance-watch-cron');
delete require.cache[require.resolve(modPath)];
const watch = require(modPath);

let passed = 0;
let failed = 0;
function check(label, fn) {
  try {
    fn();
    passed += 1;
    console.log('PASS ' + label);
  } catch (e) {
    failed += 1;
    console.log('FAIL ' + label + ' — ' + e.message);
  }
}

/** Поддельная БД: settings + users, запоминает уведомления. */
function makeDb(opts) {
  const o = opts || {};
  const store = new Map();
  if (o.aiConfig !== null) {
    store.set('ai_config', {
      value_json: JSON.stringify(o.aiConfig || {
        openai_url: 'https://routerai.ru/api/v1/chat/completions',
        openai_api_key: 'test-key',
        openai_model: 'deepseek/deepseek-v4.1-flash-1017'
      })
    });
  }
  const notifications = [];
  const seen = new Map();
  const db = {
    _store: store,
    _notifications: notifications,
    query: async (sql, params) => {
      if (/FROM settings\s+WHERE key = \$1/.test(sql)) {
        const row = store.get(params[0]);
        return { rows: row ? [{ value_json: row.value_json }] : [] };
      }
      // _loadAiConfig читает ключ литералом: `WHERE key = 'ai_config'`.
      if (/FROM settings/.test(sql) && /'ai_config'/.test(sql)) {
        const row = store.get('ai_config');
        return { rows: row ? [{ value_json: row.value_json }] : [] };
      }
      if (/INSERT INTO settings/.test(sql)) {
        store.set(params[0], { value_json: params[1] });
        return { rows: [] };
      }
      if (/FROM users/.test(sql)) {
        return { rows: [{ id: 1, name: 'Директор' }, { id: 2, name: 'Админ' }] };
      }
      return { rows: [] };
    }
  };
  // notify создаёт модуль через require — подменяем его кэш до старта проверки.
  return { db, notifications, seen };
}

/** Ответ провайдера. */
function resp(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body || ''
  };
}

const settingsOf = (db) => {
  const row = db._store.get('llm_balance_watch');
  return row ? JSON.parse(row.value_json) : null;
};

(async () => {
  // Подменяем notify ДО первого вызова: модуль берёт его при start(), но
  // runCheck смотрит _notify — выставляем через временный start/stop.
  const notifyPath = require.resolve('../src/services/notify');
  const stubs = { fm: null };
  require.cache[notifyPath] = {
    id: notifyPath,
    filename: notifyPath,
    loaded: true,
    exports: {
      createNotification: async (db, payload) => {
        db._notifications.push(payload);
        return { ok: true };
      }
    }
  };

  const log = { info() {}, warn() {} };

  // W1: 402 → empty + одно уведомление
  {
    const { db } = makeDb({});
    db._notifications = [];
    watch.start(db, log);
    watch.stop();
    const st = await watch.runCheck(db, log, async () => resp(402, '{"error":"insufficient funds"}'));
    check('W1 402 → empty и одно уведомление', () => {
      assert.strictEqual(st.last_status, 'empty', 'статус=' + st.last_status);
      assert.strictEqual(db._notifications.length, 2, 'уведомлений=' + db._notifications.length);
      assert.ok(st.notified_at, 'notified_at не выставлен');
    });
  }

  // W2: повтор при пустой казне не дублирует
  {
    const { db } = makeDb({});
    db._notifications = [];
    const st1 = await watch.runCheck(db, log, async () => resp(402, 'insufficient'));
    const first = db._notifications.length;
    const st2 = await watch.runCheck(db, log, async () => resp(402, 'insufficient'));
    check('W2 повтор не дублирует уведомления', () => {
      assert.strictEqual(first, 2, 'первое уведомление=' + first);
      assert.strictEqual(db._notifications.length, 2, 'стало=' + db._notifications.length);
      assert.ok(st2.notified_at, 'notified_at потерян');
      assert.ok(st1.empty_since, 'empty_since не записан');
    });
  }

  // W3: 200 → ok + тревога сброшена
  {
    const { db } = makeDb({});
    await watch.runCheck(db, log, async () => resp(402, 'insufficient'));
    const st = await watch.runCheck(db, log, async () => resp(200, '{}'));
    check('W3 200 → ok, тревога сброшена', () => {
      assert.strictEqual(st.last_status, 'ok');
      assert.strictEqual(st.notified_at, null, 'notified_at не сброшен');
      assert.strictEqual(st.empty_since, null, 'empty_since не сброшен');
    });
  }

  // W4: после пополнения новая пустота снова уведомляет
  {
    const { db } = makeDb({});
    db._notifications = [];
    await watch.runCheck(db, log, async () => resp(402, 'insufficient'));
    const afterEmpty = db._notifications.length;
    await watch.runCheck(db, log, async () => resp(200, '{}'));
    await watch.runCheck(db, log, async () => resp(402, 'insufficient'));
    check('W4 новая пустота уведомляет снова', () => {
      assert.strictEqual(afterEmpty, 2);
      assert.strictEqual(db._notifications.length, 4, 'всего=' + db._notifications.length);
    });
  }

  // W5: 500 → unavailable, 401 → auth, без уведомлений
  {
    const { db } = makeDb({});
    db._notifications = [];
    const s5 = await watch.runCheck(db, log, async () => resp(500, 'boom'));
    const s4 = await watch.runCheck(db, log, async () => resp(401, 'nope'));
    check('W5 500/401 не кричат о пополнении', () => {
      assert.strictEqual(s5.last_status, 'unavailable');
      assert.strictEqual(s4.last_status, 'auth');
      assert.strictEqual(db._notifications.length, 0);
    });
  }

  // W6: нет ai_config
  {
    const { db } = makeDb({ aiConfig: null });
    const st = await watch.runCheck(db, log, async () => resp(200, '{}'));
    check('W6 нет ai_config → no_config без уведомления', () => {
      assert.strictEqual(st.last_status, 'no_config');
      assert.strictEqual(db._notifications.length, 0);
    });
  }

  // W7: 400 с текстом про баланс = пусто
  {
    const { db } = makeDb({});
    db._notifications = [];
    const st = await watch.runCheck(db, log,
      async () => resp(400, '{"error":{"message":"Insufficient balance"}}'));
    check('W7 текст «Insufficient balance» = пусто', () => {
      assert.strictEqual(st.last_status, 'empty');
      assert.ok(db._notifications.length > 0, 'уведомление не отправлено');
    });
  }

  // W8: состояние в settings
  {
    const { db } = makeDb({});
    await watch.runCheck(db, log, async () => resp(402, 'insufficient'));
    const saved = settingsOf(db);
    check('W8 состояние сохранено в settings', () => {
      assert.ok(saved, 'ключ не записан');
      assert.ok(saved.last_check_at, 'нет last_check_at');
      assert.strictEqual(saved.last_status, 'empty');
      assert.strictEqual(saved.last_http, 402);
    });
  }

  console.log('\n=== ИТОГ ===');
  console.log(failed ? `ПРОВАЛОВ: ${failed}` : `ВСЁ ЗЕЛЁНОЕ: ${passed} проверок`);
  process.exit(failed ? 1 : 0);
})();

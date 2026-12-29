'use strict';

/**
 * Sticky failover RouterAI → PlusVibe: маппинг моделей + 402 → backup → both empty.
 */

process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-password';

jest.mock('../../src/services/db', () => ({
  query: jest.fn(async () => ({ rows: [] })),
}));

const {
  toPlusVibeModelId,
  MODEL_DEFAULT,
  MODEL_FAST,
  MODEL_LONG,
  MODEL_EMBED_PRIMARY,
  PLUSVIBE_MODEL_MAP,
} = require('../../src/services/ai-models');

const ai = require('../../src/services/ai-provider');
const balanceWatch = require('../../src/services/llm-balance-watch-cron');

describe('toPlusVibeModelId', () => {
  test('DEFAULT → deepseek-v4.1-flash-1214 (D-588: :mint снят)', () => {
    expect(toPlusVibeModelId(MODEL_DEFAULT)).toBe('deepseek-v4.1-flash-1214');
    expect(toPlusVibeModelId('deepseek/deepseek-v4.1-flash-1214')).toBe('deepseek-v4.1-flash-1214');
    // legacy 1017 сводится к живому каналу 1214
    expect(toPlusVibeModelId('deepseek/deepseek-v4.1-flash-1017')).toBe('deepseek-v4.1-flash-1214');
  });

  test('FAST → gemini-3.8-flash', () => {
    expect(toPlusVibeModelId(MODEL_FAST)).toBe('google/gemini-3.8-flash');
    expect(toPlusVibeModelId('google/gemini-3.5-flash')).toBe('google/gemini-3.8-flash');
  });

  test('LONG → grok-4.7', () => {
    expect(toPlusVibeModelId(MODEL_LONG)).toBe('grok-4.7');
    expect(toPlusVibeModelId('x-ai/grok-4.20')).toBe('grok-4.7');
  });

  test('embeddings → text-embedding-3-small', () => {
    expect(toPlusVibeModelId(MODEL_EMBED_PRIMARY)).toBe('text-embedding-3-small');
    expect(toPlusVibeModelId('openai/text-embedding-3-small')).toBe('text-embedding-3-small');
  });

  test('map covers chat tiers', () => {
    expect(PLUSVIBE_MODEL_MAP[MODEL_DEFAULT]).toBeTruthy();
    expect(PLUSVIBE_MODEL_MAP[MODEL_FAST]).toBeTruthy();
    expect(PLUSVIBE_MODEL_MAP[MODEL_LONG]).toBeTruthy();
  });
});

describe('friendlyChatError / treasury messages', () => {
  afterEach(() => {
    ai._resetGatewayState();
  });

  test('обычный 402 → TREASURY_EMPTY_MSG', () => {
    const err = new ai.AIProviderError({
      code: 'insufficient_funds',
      status: 402,
      providerMessage: 'Недостаточно средств',
    });
    const f = ai.friendlyChatError(err);
    expect(f.code).toBe('insufficient_funds');
    expect(f.message).toBe(ai.TREASURY_EMPTY_MSG);
  });

  test('bothEmpty → TREASURY_BOTH_EMPTY_MSG', () => {
    const err = new ai.AIProviderError({
      code: 'insufficient_funds',
      status: 402,
      providerMessage: ai.TREASURY_BOTH_EMPTY_MSG,
      bothEmpty: true,
    });
    const f = ai.friendlyChatError(err);
    expect(f.message).toBe(ai.TREASURY_BOTH_EMPTY_MSG);
    expect(err.userMessage()).toBe(ai.TREASURY_BOTH_EMPTY_MSG);
  });
});

describe('sticky gateway + fetchChatWithFailover', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    ai._resetGatewayState();
    ai._setBackupConfigForTests({
      key: '',
      url: 'https://gw.plusvibeapi.ru/v1/chat/completions',
      primaryKey: 'sk-primary-test',
      primaryUrl: 'https://routerai.ru/api/v1/chat/completions',
      gateway: 'primary',
    });
  });

  test('primary 402 → backup 200, модель замаплена', async () => {
    ai._setBackupConfigForTests({
      primaryKey: 'sk-primary-test',
      primaryUrl: 'https://routerai.ru/api/v1/chat/completions',
      key: 'sk-pv-backup-test',
      url: 'https://gw.plusvibeapi.ru/v1/chat/completions',
      gateway: 'primary',
    });

    const calls = [];
    global.fetch = jest.fn(async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), model: body.model, auth: init.headers.Authorization });
      if (String(url).includes('routerai.ru')) {
        return {
          ok: false,
          status: 402,
          text: async () => JSON.stringify({ error: 'Недостаточно средств' }),
          clone() { return this; },
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: 'pong' } }],
        }),
        json: async () => ({ choices: [{ message: { content: 'pong' } }] }),
        clone() { return this; },
      };
    });

    const res = await ai.fetchChatWithFailover({
      body: {
        model: MODEL_DEFAULT,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
      },
    });

    expect(res.ok).toBe(true);
    expect(ai.getActiveGateway()).toBe('backup');
    expect(calls.length).toBeGreaterThanOrEqual(2);
    const backupCall = calls.find((c) => String(c.url).includes('plusvibe'));
    expect(backupCall).toBeTruthy();
    expect(backupCall.model).toBe('deepseek-v4.1-flash-1214');
    expect(backupCall.auth).toContain('sk-pv-backup-test');
  });

  test('оба 402 → bothEmpty error', async () => {
    ai._setBackupConfigForTests({
      primaryKey: 'sk-primary-test',
      primaryUrl: 'https://routerai.ru/api/v1/chat/completions',
      key: 'sk-pv-backup-test',
      url: 'https://gw.plusvibeapi.ru/v1/chat/completions',
      gateway: 'primary',
    });

    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 402,
      text: async () => JSON.stringify({ error: 'Insufficient balance' }),
      clone() { return this; },
    }));

    await expect(
      ai.fetchChatWithFailover({
        body: {
          model: MODEL_DEFAULT,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
        },
      })
    ).rejects.toMatchObject({
      code: 'insufficient_funds',
      bothEmpty: true,
    });
    expect(ai.getActiveGateway()).toBe('backup');
  });

  test('restorePrimary снимает sticky', async () => {
    ai._setBackupConfigForTests({
      key: 'sk-pv-backup-test',
      gateway: 'backup',
      primaryKey: 'sk-primary',
    });
    expect(ai.getActiveGateway()).toBe('backup');
    await ai.restorePrimary('test');
    expect(ai.getActiveGateway()).toBe('primary');
  });
});

describe('llm-balance-watch dual probe', () => {
  const db = {
    query: jest.fn(async (sql) => {
      if (String(sql).includes("key = 'ai_config'") || String(sql).includes('ai_config')) {
        return {
          rows: [{
            value_json: JSON.stringify({
              openai_url: 'https://routerai.ru/api/v1/chat/completions',
              openai_api_key: 'sk-primary',
              openai_model: MODEL_DEFAULT,
              backup_openai_url: 'https://gw.plusvibeapi.ru/v1/chat/completions',
              backup_openai_api_key: 'sk-backup',
            }),
          }],
        };
      }
      return { rows: [] };
    }),
  };

  afterEach(() => {
    ai._resetGatewayState();
    ai._setBackupConfigForTests({
      key: 'sk-backup',
      primaryKey: 'sk-primary',
      gateway: 'primary',
    });
  });

  test('primary empty + backup ok → on_backup + sticky', async () => {
    ai._setBackupConfigForTests({
      key: 'sk-backup',
      primaryKey: 'sk-primary',
      gateway: 'primary',
    });
    const fetchImpl = async (url) => {
      if (String(url).includes('routerai')) {
        return {
          ok: false,
          status: 402,
          text: async () => 'Недостаточно средств',
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };
    const state = await balanceWatch.runCheck(db, null, fetchImpl);
    expect(state.last_status).toBe('on_backup');
    expect(state.gateway).toBe('backup');
    expect(ai.getActiveGateway()).toBe('backup');
  });

  test('оба пусты → both_empty', async () => {
    ai._setBackupConfigForTests({
      key: 'sk-backup',
      primaryKey: 'sk-primary',
      gateway: 'primary',
    });
    const fetchImpl = async () => ({
      ok: false,
      status: 402,
      text: async () => 'Insufficient balance',
    });
    const state = await balanceWatch.runCheck(db, null, fetchImpl);
    expect(state.last_status).toBe('both_empty');
  });

  test('primary ok → restore primary', async () => {
    ai._setBackupConfigForTests({
      key: 'sk-backup',
      primaryKey: 'sk-primary',
      gateway: 'backup',
    });
    const fetchImpl = async () => ({ ok: true, status: 200, text: async () => '{}' });
    const state = await balanceWatch.runCheck(db, null, fetchImpl);
    expect(state.last_status).toBe('ok');
    expect(ai.getActiveGateway()).toBe('primary');
  });
});

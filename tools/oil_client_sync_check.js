/**
 * Клиентская синхронизация ASGARD OIL.
 *
 * Два инварианта, которые нарушались больше всего:
 *   1. прогресс течёт только ВВЕРХ — сервер не может понизить поле клиента;
 *   2. локальные руны не перетираются серверным балансом;
 *   3. сброс прогресса доходит до сервера.
 *
 *   node tools/oil_client_sync_check.js  (нужен dev server на 8777)
 */
'use strict';

const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(`PAGEERROR ${e.message}`));

  let fail = 0;
  const check = (name, ok, detail) => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
    if (!ok) fail += 1;
  };

  await page.goto('http://127.0.0.1:8777/demo/shot.html?rigs=1&tier=1', { waitUntil: 'load' });
  await page.waitForFunction('window.__ready===true');

  // ── снимок уходит наверх с локальным прогрессом ───────────────────────────
  const snap = await page.evaluate(async () => {
    localStorage.setItem('asgard_token', 'test-token');
    const g = window.__game;
    g.state.rigs = Array.from({ length: 5 }, (_, i) => ({
      id: `rig-${i + 1}`, index: i + 1, location: 'yard', tier: 4, stored: 0,
      mods: { motor: 3, drill: 1, tank: 2 }, phase: 0,
    }));
    g.state.runes = 250000;
    g.state.stored = 48000;
    g.state.reservoirLevel = 5;

    const calls = [];
    let body = null;
    window.fetch = async (url, opts) => {
      calls.push(String(url));
      if (String(url).includes('/snapshot')) body = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ ok: true, rates: {} }) };
    };

    await g.syncServer();
    return { calls, body, rigs: g.state.rigs.length, runes: g.state.runes };
  });

  check('asgard_token принимается как авторизация', snap.calls.length > 0);
  check('клиент отправляет снимок', snap.calls.some((u) => u.includes('/api/oil/snapshot')), snap.calls.join(', '));
  check('снимок содержит все качалки', snap.body?.rigs?.length === 5, String(snap.body?.rigs?.length));
  check('снимок содержит ступени', snap.body?.rigs?.[0]?.tier === 4, String(snap.body?.rigs?.[0]?.tier));
  check('снимок содержит модули', snap.body?.rigs?.[0]?.motor === 3, String(snap.body?.rigs?.[0]?.motor));
  check('снимок содержит резервуар', snap.body?.reservoirLevel === 5, String(snap.body?.reservoirLevel));
  check('снимок содержит накопленную нефть', snap.body?.stored === 48000, String(snap.body?.stored));
  check('снимок содержит локацию', snap.body?.currentLocation === 'yard', String(snap.body?.currentLocation));
  check('локальный прогресс не тронут отправкой', snap.rigs === 5 && snap.runes === 250000,
    `качалок ${snap.rigs}, рун ${snap.runes}`);

  // ── РЕГРЕСС: сервер прислал бедный прогресс — клиент его игнорирует ───────
  const regression = await page.evaluate(async () => {
    const g = window.__game;
    g.state.rigs = Array.from({ length: 12 }, (_, i) => ({
      id: `rig-${i + 1}`, index: i + 1, location: 'yard', tier: 6, stored: 0,
      mods: { motor: 2, drill: 2, tank: 2 }, phase: 0,
    }));
    g.state.runes = 500000;
    g.state.stored = 48000;
    g.state.reservoirLevel = 5;

    // сервер отстал и отвечает старой копией
    window.fetch = async () => ({
      ok: true,
      json: async () => ({
        server: true,
        player: { currentLocation: 'yard', reservoirLevel: 0, effLevel: 0, stored: 0, settings: {} },
        runesGame: 0,
        rigs: [{ slot: 1, tier: 1, mods: { motor: 0, drill: 0, tank: 0 } }],
        unlocked: { yard: 0 },
      }),
    });
    await g.syncServer();
    return {
      rigs: g.state.rigs.length,
      tier0: g.state.rigs[0]?.tier,
      runes: g.state.runes,
      stored: g.state.stored,
      reservoir: g.state.reservoirLevel,
      power: g.state.rigs.reduce((s, r) => s + r.tier, 0),
    };
  });

  check('бедный ответ сервера не стирает качалки', regression.rigs === 12, `${regression.rigs}`);
  check('бедный ответ сервера не понижает ступени', regression.tier0 === 6, `${regression.tier0}`);
  check('бедный ответ сервера не обнуляет руны', regression.runes === 500000, `${regression.runes}`);
  check('бедный ответ сервера не обнуляет резервуар', regression.stored === 48000, `${regression.stored}`);
  check('бедный ответ сервера не понижает уровень резервуара', regression.reservoir === 5, `${regression.reservoir}`);
  check('сила поля сохранена', regression.power === 72, `${regression.power}`);

  // ── продажа не возрождает проданные баррели ───────────────────────────────
  const sell = await page.evaluate(async () => {
    const g = window.__game;
    g.state.stored = 48000;
    g.state.runes = 100000;
    const before = { stored: g.state.stored, runes: g.state.runes };
    g.sell();
    const afterSell = { stored: g.state.stored, runes: g.state.runes };
    // сервер отвечает своей старой копией (20000 баррелей)
    window.fetch = async () => ({
      ok: true,
      json: async () => ({ player: { stored: 20000 }, runesGame: 0, rigs: [] }),
    });
    await g.syncServer();
    return { before, afterSell, afterSync: { stored: g.state.stored, runes: g.state.runes } };
  });
  check('продажа опустошает резервуар', sell.afterSell.stored < 1, String(sell.afterSell.stored));
  check('продажа начисляет руны', sell.afterSell.runes > sell.before.runes, `${sell.afterSell.runes}`);
  check('sync не возвращает проданные баррели', sell.afterSync.stored < 1, String(sell.afterSync.stored));
  check('sync не меняет руны', sell.afterSync.runes === sell.afterSell.runes,
    `${sell.afterSync.runes} vs ${sell.afterSell.runes}`);

  // ── сброс доходит до сервера ──────────────────────────────────────────────
  const resetCheck = await page.evaluate(async () => {
    const g = window.__game;
    const calls = [];
    window.fetch = async (url) => { calls.push(String(url)); return { ok: true, json: async () => ({}) }; };
    g.hardReset();
    await new Promise((r) => setTimeout(r, 60));
    return { calls, rigs: g.state.rigs.length, runes: g.state.runes };
  });
  check('сброс вызывает серверный /reset', resetCheck.calls.some((u) => u.includes('/api/oil/reset')),
    resetCheck.calls.join(', ') || 'нет вызовов');
  check('после сброса локально одна качалка', resetCheck.rigs === 1, String(resetCheck.rigs));
  check('после сброса руны нулевые', resetCheck.runes === 0, String(resetCheck.runes));

  // ── обмен не затирает локальные руны ──────────────────────────────────────
  const exchange = await page.evaluate(async () => {
    const g = window.__game;
    g.state.runes = 250000;
    window.fetch = async () => ({
      ok: true,
      json: async () => ({ ok: true, direction: 'in', fieldSpent: 1, gameGained: 100, runesGame: 100 }),
    });
    const before = g.state.runes;
    await g.exchange('in', 1);
    return { before, after: g.state.runes };
  });
  check('обмен прибавляет ровно операцию, а не затирает баланс',
    exchange.after === exchange.before + 100, `${exchange.before} -> ${exchange.after}`);

  check('нет JS-ошибок', errs.length === 0, errs.slice(0, 3).join(' | '));

  await browser.close();
  console.log(fail === 0 ? '\nCLIENT SYNC OK' : `\nCLIENT SYNC FAIL: ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
})();

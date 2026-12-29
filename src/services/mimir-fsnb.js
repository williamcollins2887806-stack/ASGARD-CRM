'use strict';
/**
 * mimir-fsnb.js — read-only прослойка ФСНБ/ФГИС ЦС для Мимира (27.12.2026).
 *
 * Зачем: Мимир не должен выдумывать шифры ГЭСН/ФЕР и сметные цены. Базы
 * ФСНБ (fsnb.sqlite) и индексов ФГИС ЦС (indices.sqlite) — SQLite; на проде
 * Node 20 без sqlite-модуля, зато есть /usr/bin/python3 со sqlite3 и FTS5.
 * Поэтому запрос уходит в `fsnb_bridge.py` (read-only, фиксированные action,
 * никакого SQL от модели), а здесь — валидация аргументов, таймаут и JSON.
 *
 * Базы ставятся на прод в /opt/fsnb/data (FSNB_DATA_DIR), локально —
 * D:\tools\smeta-mcp\data (через env FSNB_DATA_DIR/FSNB_DB/FSNB_INDICES_DB).
 */

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const BRIDGE = path.join(__dirname, 'fsnb_bridge.py');
const DEFAULT_PY = process.env.FSNB_PYTHON || (process.platform === 'win32' ? 'python' : '/usr/bin/python3');
const TIMEOUT_MS = parseInt(process.env.FSNB_TIMEOUT_MS || '15000', 10);
const ACTIONS = new Set(['search', 'rate_get', 'resolve', 'composition', 'bases', 'index_get', 'index_meta']);

function dbPath() {
  if (process.env.FSNB_DB) return process.env.FSNB_DB;
  const dir = process.env.FSNB_DATA_DIR || (process.platform === 'win32' ? 'D:/tools/smeta-mcp/data' : '/opt/fsnb/data');
  return path.join(dir, 'fsnb.sqlite');
}
function indicesPath() {
  if (process.env.FSNB_INDICES_DB) return process.env.FSNB_INDICES_DB;
  const dir = process.env.FSNB_DATA_DIR || (process.platform === 'win32' ? 'D:/tools/smeta-mcp/data' : '/opt/fsnb/data');
  return path.join(dir, 'indices.sqlite');
}

/** Скалярная строка/число/флаг без объектов — аргументы модели не доверяем. */
function scalar(v, maxLen) {
  if (v == null) return undefined;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  const s = String(v).trim();
  if (!s) return undefined;
  return s.slice(0, maxLen || 200);
}

function runBridge(action, args, opts) {
  const a = args || {};
  const o = opts || {};
  if (!ACTIONS.has(action)) {
    return Promise.resolve({ ok: false, error: 'неизвестное действие: ' + String(action || '').slice(0, 40) });
  }
  const needDb = !['index_get', 'index_meta'].includes(action);
  const p = needDb ? dbPath() : indicesPath();
  if (o.checkFiles !== false && !fs.existsSync(p)) {
    return Promise.resolve({
      ok: false,
      error: (needDb ? 'база ФСНБ' : 'база индексов ФГИС ЦС') + ' не установлена на этом сервере (' + p + ')',
    });
  }
  const payload = {};
  for (const [k, v] of Object.entries(a)) {
    const s = scalar(v, k === 'query' ? 300 : 120);
    if (s !== undefined) payload[k] = s;
  }
  if (payload.limit != null) {
    const n = Number(payload.limit);
    payload.limit = Number.isFinite(n) ? Math.max(1, Math.min(Math.floor(n), 50)) : 20;
  }
  const py = o.python || DEFAULT_PY;
  const script = o.bridge || BRIDGE;
  return new Promise((resolve) => {
    execFile(py, [script, action, JSON.stringify(payload)], {
      timeout: TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: Object.assign({}, process.env, {
        PYTHONIOENCODING: 'utf-8',
        FSNB_DATA_DIR: process.env.FSNB_DATA_DIR || (process.platform === 'win32' ? 'D:/tools/smeta-mcp/data' : '/opt/fsnb/data'),
      }),
    }, (err, stdout, stderr) => {
      const txt = String(stdout || '').trim();
      if (txt) {
        try {
          const j = JSON.parse(txt);
          if (j && typeof j === 'object') { resolve(j); return; }
        } catch (_) { /* ниже — ошибка */ }
      }
      if (err) {
        const code = err.killed || /ETIMEDOUT/.test(String(err.code || '')) ? 'timeout' : 'exec';
        resolve({ ok: false, error: 'прослойка ФСНБ не ответила (' + code + '): ' + String(err.message || '').slice(0, 160) });
        return;
      }
      resolve({ ok: false, error: 'прослойка ФСНБ вернула не JSON: ' + (txt || String(stderr || '').slice(0, 160)).slice(0, 200) });
    });
  });
}

module.exports = { runBridge, ACTIONS, dbPath, indicesPath, BRIDGE, DEFAULT_PY };

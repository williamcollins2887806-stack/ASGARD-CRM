#!/usr/bin/env node
'use strict';

/**
 * ASGARD CRM — watchdog OCR-воркера (страховка D-536, 30.11.2026).
 *
 * ── Зачем ────────────────────────────────────────────────────────────────────
 * Основная защита от «завис на документе» — пул воркер-потоков с таймаутом
 * (parse-pool.js): зависший разбор прерывается и уходит в retry. Watchdog —
 * второй слой: если процесс всё же застрял (например, завис синхронный код
 * ВНЕ пула), сторожевая служба возвращает зависшие задания в очередь и
 * перезапускает ТОЛЬКО asgard-crm.
 *
 * ── Как работает ─────────────────────────────────────────────────────────────
 * 1. Ищем job в status='processing' со started_at старше MAX_PROCESSING (мин).
 * 2. Нашёлся — процесс застрял: логируем, job → 'pending' (attempts не трогаем,
 *    его ведёт воркер), перезапускаем сервис.
 * 3. Между перезапусками держим паузу (cooldown) через файл-маркер, чтобы не
 *    устроить цикл рестартов.
 *
 * Запускается systemd-таймером раз в N минут. Ничего не удаляет.
 */

require('dotenv').config();
const fs = require('fs');
const { execFileSync } = require('child_process');
const { Pool } = require('pg');

const MAX_PROCESSING_MIN = Math.max(5, parseInt(process.env.OCR_WATCHDOG_MAX_MIN || '25', 10));
const COOLDOWN_SEC = Math.max(60, parseInt(process.env.OCR_WATCHDOG_COOLDOWN || '600', 10));
const SERVICE = process.env.OCR_WATCHDOG_SERVICE || 'asgard-crm';
const MARKER = process.env.OCR_WATCHDOG_MARKER || '/tmp/asgard-ocr-watchdog.last';
const DRY = process.argv.includes('--dry-run');

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'asgard_crm',
});

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

(async () => {
  const stuck = await pool.query(
    `SELECT id, tender_id, attempts,
            round(extract(epoch from (now() - started_at))) AS sec
       FROM tender_ocr_jobs
      WHERE status = 'processing'
        AND started_at < NOW() - ($1 || ' minutes')::interval
      ORDER BY started_at ASC LIMIT 5`,
    [String(MAX_PROCESSING_MIN)]
  );

  if (!stuck.rows.length) {
    log(`ok: нет processing старше ${MAX_PROCESSING_MIN} мин`);
    await pool.end();
    return;
  }

  log('НАЙДЕН зависший processing: ' +
    stuck.rows.map((r) => `job#${r.id} tender#${r.tender_id} ${r.sec}s`).join(', '));

  const ids = stuck.rows.map((r) => r.id);
  await pool.query(
    `UPDATE tender_ocr_jobs
        SET status = 'pending',
            last_error = COALESCE(last_error,'') || ' | watchdog: stuck processing',
            scheduled_at = NOW(), updated_at = NOW()
      WHERE id = ANY($1::int[])`,
    [ids]
  );
  log(`jobs → pending: ${ids.join(', ')}`);

  if (DRY) {
    log('--dry-run: рестарт не выполняю');
    await pool.end();
    return;
  }

  // Cooldown: не перезапускаем чаще, чем раз в COOLDOWN_SEC.
  const now = Math.floor(Date.now() / 1000);
  let lastRestart = 0;
  try { lastRestart = parseInt(fs.readFileSync(MARKER, 'utf8'), 10) || 0; } catch (_) {}
  if (now - lastRestart < COOLDOWN_SEC) {
    log(`cooldown: последний рестарт ${now - lastRestart}s назад (< ${COOLDOWN_SEC}s) — пропускаю`);
    await pool.end();
    return;
  }

  try {
    log(`перезапускаю ${SERVICE} …`);
    execFileSync('systemctl', ['restart', SERVICE], { timeout: 60000 });
    try { fs.writeFileSync(MARKER, String(now)); } catch (_) {}
    log(`${SERVICE} перезапущен`);
  } catch (e) {
    log(`ОШИБКА рестарта ${SERVICE}: ${e && e.message}`);
  }

  await pool.end();
})().catch((e) => {
  console.error('watchdog FATAL:', e && e.message);
  process.exit(1);
});

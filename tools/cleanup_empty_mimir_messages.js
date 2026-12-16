#!/usr/bin/env node
'use strict';

/**
 * Зачистка пустых ответов Мимира (15.12.2026).
 *
 * ── Дефект ──────────────────────────────────────────────────────────────
 * Placeholder ответа создаётся на старте хода (`mimir_messages`,
 * role='assistant', content=''). Если прогон умер — падение процесса,
 * рестарт при деплое, обрыв по дедлайну — строка остаётся ПУСТОЙ НАВСЕГДА.
 * РП видит пустой пузырь и не понимает, был ответ или нет.
 *
 * Найдено на проде 15.12.2026 — 11 бесед:
 *   1216(4), 1227(1), 1232(2), 1238(1), 1244(2), 1247(1), 1248(2),
 *   1249(1), 1269(1), 1270(3), 1272(1)
 * Самая показательная — 1270 (Андросов): «???», «завис?» — и пустота.
 *
 * ── Что делает ──────────────────────────────────────────────────────────
 * Пустым ответам ставит честный текст, а не удаляет строку: удаление
 * сдвинуло бы нумерацию и разошлось бы с тем, что РП уже видел.
 *
 * Трогает ТОЛЬКО строки без единого байта содержимого и без метаданных
 * (файлы/блоки/шаги) — ответ с карточками не пустой, даже если текст пуст.
 *
 * ── Как запускать ───────────────────────────────────────────────────────
 *   node tools/cleanup_empty_mimir_messages.js             # показать (dry-run)
 *   node tools/cleanup_empty_mimir_messages.js --apply      # записать
 *   node tools/cleanup_empty_mimir_messages.js --conv 1270  # только беседа
 *
 * По умолчанию — dry-run. Запись только с явным `--apply`: это прод-данные.
 */

const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const APPLY = process.argv.includes('--apply');
const convArgIdx = process.argv.indexOf('--conv');
const ONLY_CONV = convArgIdx > -1 ? Number(process.argv[convArgIdx + 1]) || 0 : 0;

/** Текст-заглушка. Тот же, что ставит `resumeStaleRuns`. */
const FILLER = 'Ответ прерван перезапуском сервиса — данные и файлы чата сохранены. '
  + 'Повторите вопрос.';

async function main() {
  const db = require('../src/services/db');

  // Условие «строго пустой ответ»:
  //   • роль assistant;
  //   • content пуст или только пробелы;
  //   • в metadata нет files/blocks/steps (иначе ответ содержательный).
  const where = [
    "role = 'assistant'",
    "COALESCE(content, '') = ''",
    "COALESCE(metadata, '{}'::jsonb) = '{}'::jsonb"
  ];
  const params = [];
  if (ONLY_CONV) {
    params.push(ONLY_CONV);
    where.push('conversation_id = $' + params.length);
  }

  const rows = (await db.query(
    `SELECT id, conversation_id, created_at
       FROM mimir_messages
      WHERE ${where.join(' AND ')}
      ORDER BY conversation_id, id`,
    params
  )).rows || [];

  if (!rows.length) {
    console.log('Пустых ответов не найдено — зачистка не нужна.');
    await db.end();
    return;
  }

  const byConv = new Map();
  for (const r of rows) {
    const k = Number(r.conversation_id);
    byConv.set(k, (byConv.get(k) || 0) + 1);
  }

  console.log('Найдено пустых ответов: ' + rows.length + ' в ' + byConv.size + ' беседах');
  for (const [conv, n] of Array.from(byConv.entries()).sort((a, b) => a[0] - b[0])) {
    console.log('  беседа ' + conv + ': ' + n);
  }

  if (!APPLY) {
    console.log('\nDRY-RUN: ничего не записано.');
    console.log('Чтобы записать честный текст-заглушку:');
    console.log('  node tools/cleanup_empty_mimir_messages.js --apply');
    await db.end();
    return;
  }

  const ids = rows.map((r) => Number(r.id));
  const upd = await db.query(
    `UPDATE mimir_messages
        SET content = $2
      WHERE id = ANY($1::bigint[])
        AND COALESCE(content, '') = ''
      RETURNING id`,
    [ids, FILLER]
  );

  console.log('\nЗаполнено: ' + (upd.rowCount || 0) + ' из ' + ids.length);
  await db.end();
}

main().catch((e) => {
  console.error('FATAL: ' + (e && e.message ? e.message : e));
  process.exit(1);
});

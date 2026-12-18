#!/usr/bin/env node
'use strict';

/**
 * Прогон всех статических/поведенческих гейтов из аудита логов 14–20.10.2026
 * (D-307…D-312) одной командой.
 *
 * Зачем отдельный скрипт, а не tests/runner.js: runner поднимает БД и Playwright
 * (api/e2e/scenarios), а эти гейты — чисто локальные и должны гоняться на любом
 * шаге, включая pre-deploy. Подключение: `npm run verify:guards` и строка в
 * pre-deploy чеклисте.
 *
 * Выход: 0 — все зелёные, 1 — хотя бы один красный.
 */

const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const GUARDS = [
  // D-307: двойной ответ Fastify (async onSend + send без return)
  ['tests/fastify-onsend-guard.test.js', 'ONSEND_GUARD_OK'],
  // D-308: типизация SQL-параметров + полнота списка миграций
  ['tests/sql-cast-guard.test.js', 'SQL_CAST_GUARD_OK'],
  // D-309: смерть токена не превращается в вечный реконнект
  ['tests/huginn-sse-401.test.js', 'HUGINN_SSE_401_OK'],
  // D-310: PWA-ассеты резолвятся с вложенных роутов /m/
  ['tools/verify_mobile_pwa_assets.js', 'MOBILE_PWA_ASSETS_OK'],
  // D-320: целостность бандла /m (битая ссылка = белый экран у рабочих)
  ['tools/verify_m_bundle_integrity.js', 'M_BUNDLE_INTEGRITY_OK'],
  // D-312: LogMonitor видит ошибки приложения, а не только systemd
  ['tests/log-monitor-sight.test.js', 'LOG_MONITOR_SIGHT_OK'],
  // 06.11.2026: SSE/vapid не под анонимным rate-limit (шторм ×2455)
  ['tests/sse-vapid-rate-limit-exempt.test.js', 'SSE_VAPID_RATE_LIMIT_EXEMPT_OK'],
  // D-378: письмо для ОБС — суммы прописью, ставка НДС, единицы услуг.
  // Документ уходит внешнему контрагенту, поэтому проверка обязана быть в
  // общем прогоне, а не запускаться вручную (дефект от верификатора 25.10).
  ['tests/obs-letter.test.js', 'ИТОГ письма ОБС: PASS'],
  // 18.12.2026: письмо ОБС при >20 позициях в счёте не перечисляет строки,
  // а обобщает (эталон — Исх. № АС-2026-12-07 по ИП Купцов М.В.).
  ['tests/obs-letter-summary.test.js', 'ИТОГ сводки ОБС: PASS'],
  // ТКП через ИИ: чистота клиентского документа (D-…). Три уровня:
  // линтер сам по себе, сборка черновика, гейт на реальном PDF.
  ['tests/client-doc-lint.test.js', 'OK'],
  ['tests/tkp-ai-draft.test.js', 'OK'],
  ['tests/tkp-ai-pdf-gate.test.js', 'OK'],
  // 10.11.2026: три файла десктопа были склеены в одну строку (анимации),
  // файлы остались синтаксически валидными, но десктоп показывал пустой экран.
  // Ни node --check, ни eslint такое не поймали — нужен отдельный сканер.
  ['tools/scan_merged_strings.js', 'MERGED_STRINGS_OK'],
  // 11.11.2026: прод упал на 5 минут — новый серверный модуль был в git,
  // но не залит, а код, который его требует, уже работал. Гейт сверяет
  // файлы src и их require с продом ДО выкатки.
  ['tools/verify_src_sync.py', 'SRC_SYNC_OK'],
  // 26.11.2026: «Счета и акты» открыты ТО/рук.ТО по требованию заказчика.
  // Гейт держит списки прав синхронными на шести уровнях (API, vanilla-меню,
  // v2-меню, оба фронта, подсказки, generic data API) — расхождение даёт 403
  // на уже заполненной форме или пункт меню без страницы.
  ['tests/billing-to-access.test.js', 'BILLING_TO_ACCESS_OK'],
  // 26.11.2026: возврат «на доработку» от ТО не открывал анализ —
  // РП не мог переделать его без SQL (прецеденты: reopen_tender_1930.sql,
  // тендер #2197). Гейт держит: rework обнуляет признак закрытия,
  // заполненные поля не чистит, снимок архивирует, роут reopen есть.
  ['tests/d450-rework-reopens-analysis.test.js', 'D450_REWORK_OK'],
  // 13.12.2026 (D-568): ключ advisory-замка кассы был объявлен в трёх местах
  // по-разному (42 против hashtext('cash_balance_log')), поэтому роут и сервис
  // не сериализовались и теряли списания. Страж держит единый ключ и проверку
  // остатка до списания — без него раскол вернётся молча.
  ['tests/verify_d568_cash_lock.test.js', 'D-568 CASH-LOCK OK'],
  // 16.12.2026: контрактный гейт Мимира. Поля манифеста должны читаться
  // роутом, у каждого write-ядра — readback. Ловит класс `is_final` vs
  // `finalize` (беседы 1275/1276: 200 без изменений, ложное «закрыл»).
  ['tools/verify_mimir_contracts.js', 'CONTRACTS_OK'],
  // Контракт ответов выдачи (409 already_issued / 400 insufficient_balance)
  // проверяется СТАТИЧЕСКИ в страже выше — секция 5. Поведенческий набор
  // tests/verify_d568_issue_status.test.js сюда НЕ подключён сознательно:
  // он требует живого двойника на :3100 и клона БД, а этот прогон по
  // контракту «чисто локальный, включая pre-deploy». Подключение сделало бы
  // гейт недетерминированным (дефект, найденный верификатором 3-го раунда).
];

let failed = 0;
for (const [rel, marker] of GUARDS) {
  const started = Date.now();
  const res = spawnSync(process.execPath, [path.join(ROOT, rel)], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120000,
  });
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  const okMarker = out.includes(marker);
  const code = res.status;
  const ms = Date.now() - started;
  if (code === 0 && okMarker) {
    console.log(`PASS  ${rel}  (${ms}ms)`);
  } else {
    failed += 1;
    console.log(`FAIL  ${rel}  (exit=${code}, маркер ${okMarker ? 'есть' : 'НЕТ'}, ${ms}ms)`);
    const tail = out.trim().split('\n').slice(-12).join('\n');
    if (tail) console.log(tail.replace(/^/gm, '      '));
  }
}

console.log(`\nгейтов: ${GUARDS.length}, провалов: ${failed}`);
if (failed) {
  console.log('GUARDS_FAILED');
  process.exit(1);
}
console.log('GUARDS_OK');

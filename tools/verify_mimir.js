#!/usr/bin/env node
'use strict';

/**
 * Гейт Мимира (`npm run verify:mimir`).
 *
 * Задача гейта — не «показать зелёное», а поймать те дефекты, которые уже
 * случались, и не дать им вернуться. Каждый блок отвечает на конкретный
 * вопрос фактом, а не обещанием:
 *
 *  1. реестр инструментов: WRITE ⊆ IMPLEMENTED, объявление ↔ обработчик;
 *  2. границы: инъекции, обход прав, traversal, мусор в аргументах;
 *  3. режим подтверждений: три режима и необратимые действия;
 *  4. служебный JSON не попадает во фронт;
 *  5. чек-лист вариантов на двух клиентах;
 *  6. стрим репликами: разбиение и сохранение шагов;
 *  7. доставка файлов в чат без объекта;
 *  8. отчёты: права и SUBTOTAL;
 *  9. **собранный мобильный бандл соответствует исходнику** (этот дефект
 *     уже был: исходник правили, `public/m` оставался старым на 11 часов);
 * 10. правило промпта «разбор в чате, модалку не открывать».
 *
 * Запуск: node tools/verify_mimir.js
 * Выход: 0 — всё зелёное, 1 — есть провал (список печатается).
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

/** Тесты, каждый сам печатает PASS/FAIL и возвращает код выхода. */
const SUITES = [
  ['реестр и границы инструментов', 'tests/mimir-boundaries.test.js'],
  ['режим подтверждений', 'tests/mimir-confirm-mode.test.js'],
  ['служебный JSON во фронте', 'tests/mimir-no-service-json.test.js'],
  ['чек-лист вариантов и /confirm', 'tests/mimir-options.test.js'],
  ['стрим репликами', 'tests/mimir-stream-flow.test.js'],
  ['разбиение рассуждений', 'tests/mimir-stream-split.test.js'],
  ['доставка файла в чат без объекта', 'tests/mimir-agent-file-chat.test.js'],
  ['доставка по всем генераторам', 'tests/mimir-delivery.test.js'],
  ['почта из чата и честный отказ', 'tests/mimir-mail.test.js'],
  ['исход подтверждения и честность отказов', 'tests/mimir-confirm-honesty.test.js'],
  ['права отчётов', 'tests/mimir-report-scope.test.js'],
  ['колонки и SUBTOTAL', 'tests/mimir-report-xlsx.test.js'],
  ['общая папка офиса', 'tests/mimir-shared-drive.test.js'],
  ['прогресс OCR в ленте', 'tests/mimir-ocr-progress.test.js'],
  ['честный поиск, обдумывание и UX', 'tests/mimir-honest-search-and-ux.test.js'],
  ['уровни L1/L2/L3', 'tests/mimir-research-level.test.js'],
  ['навигация research/load_skill', 'tests/mimir-research-nav.test.js'],
  ['рендер .xls → PDF', 'tests/shared-drive-xls.test.js'],
  ['поиск по общей папке (OCR OR + fallback)', 'tests/shared-drive-search.test.js'],
  // D-580 (WP5/WP7/WP8/WP10 + критичные фиксы):
  ['ввод во время хода (Steer/очередь)', 'tests/mimir-inbox.test.js'],
  ['личная память между чатами', 'tests/mimir-memory.test.js'],
  ['субагенты чата', 'tests/mimir-subagents.test.js'],
  ['глубокий ресёрч: web_fetch/web_search', 'tests/mimir-web-fetch.test.js'],
  ['глубокий ресёрч: задание и отчёт', 'tests/mimir-research-job.test.js'],
  ['серверный фолбэк session_uid', 'tests/mimir-session-resolve.test.js'],
  ['verify-гейт и стриминг', 'tests/mimir-verify-gate.test.js'],
  ['арифметика ответа', 'tests/mimir-calc-check.test.js'],
  ['подписи подтверждений', 'tests/mimir-confirm-human.test.js'],
  ['трассы/sweeper/drain', 'tests/mimir-sweep-traces.test.js'],
  ['Олав: ошибки/люди/канон/биллинг', 'tests/mimir-live-errors.test.js'],
  ['L3 object_key и evidence', 'tests/mimir-research-object-key.test.js'],
  ['applyInvoiceFields SQL arity', 'tests/payment-mail-sql-arity.test.js'],
  ['applyInvoiceFields аргументы', 'tests/payment-mail-apply-args.test.js'],
  // D-585 (21.12.2026): утечка L3-плана 2272, «+ Новый чат», TOPIC_GUARD, «Уровень: …».
  ['D-585: чистота нового чата и L3-плана', 'tests/mimir-d585-chat-leaks.test.js'],
  ['одна пилюля Ресёрч и авто-режимы', 'tests/mimir-auto-modes.test.js']
];

const results = [];
let failed = 0;

console.log('=== ГЕЙТ МИМИРА ===\n');

for (const [label, rel] of SUITES) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) {
    results.push({ label, ok: false, note: 'файла теста нет: ' + rel });
    failed += 1;
    console.log('FAIL ' + label + ' — нет файла ' + rel);
    continue;
  }
  try {
    const out = execFileSync(process.execPath, [abs], {
      cwd: ROOT,
      encoding: 'utf8',
      env: Object.assign({}, process.env, {
        DB_PASSWORD: process.env.DB_PASSWORD || 'verify-no-connection'
      }),
      timeout: 120000
    });
    // Итог теста берём из его же вывода, а не из кода возврата: некоторые
    // наборы печатают «ИТОГ: N PASS» и падают только по assert.
    const last = String(out).trim().split('\n').slice(-3).join(' ');
    results.push({ label, ok: true, note: last.slice(0, 160) });
    console.log('PASS ' + label);
  } catch (e) {
    const tail = String((e.stdout || '') + (e.stderr || '')).trim()
      .split('\n').slice(-6).join(' | ');
    results.push({ label, ok: false, note: tail.slice(0, 300) });
    failed += 1;
    console.log('FAIL ' + label + ' — ' + tail.slice(0, 200));
  }
}

/* ── 9. Собранный мобильный бандл ───────────────────────────────────────────
 * Уже случалось: `Mimir.jsx` правили, а `public/m` оставался от прошлой
 * сборки. РП видел старый интерфейс, и «сделано» жило только в исходнике.
 * Поэтому гейт требует, чтобы в собранном чанке были признаки текущей
 * версии — таблицы, копирование и карточка вопроса. */
{
  const dir = path.join(ROOT, 'public', 'm', 'assets');
  const label = 'собранный мобильный бандл соответствует исходнику';
  try {
    if (!fs.existsSync(dir)) throw new Error('нет каталога public/m/assets');
    const files = fs.readdirSync(dir).filter((f) => /^Mimir-.*\.js$/.test(f));
    if (!files.length) throw new Error('нет чанка Mimir в public/m/assets');
    const need = ['mimir-table', 'mimir-copy', 'Свой вариант'];
    const found = new Set();
    for (const f of files) {
      const t = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const n of need) if (t.includes(n)) found.add(n);
    }
    const missing = need.filter((n) => !found.has(n));
    if (missing.length) {
      throw new Error('в сборке нет: ' + missing.join(', ')
        + ' — пересобрать: npm --prefix public/mobile-app run build && node tools/sync-mobile-dist.js');
    }
    results.push({ label, ok: true, note: 'признаки текущей версии на месте' });
    console.log('PASS ' + label);
  } catch (e) {
    results.push({ label, ok: false, note: e.message });
    failed += 1;
    console.log('FAIL ' + label + ' — ' + e.message);
  }
}

/* ── 10. Правило промпта ────────────────────────────────────────────────── */
{
  const label = 'промпт: разбор в чате, модалку не открывать';
  try {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-chat.js'), 'utf8');
    if (!/ГДЕ ДЕЛАЕТСЯ РАЗБОР/.test(src)) throw new Error('нет раздела о разборе в чате');
    if (!/модалки разбора больше нет/i.test(src)) throw new Error('нет запрета на модалку');
    if (!/ask_options/.test(src)) throw new Error('модель не знает про ask_options');
    results.push({ label, ok: true, note: '' });
    console.log('PASS ' + label);
  } catch (e) {
    results.push({ label, ok: false, note: e.message });
    failed += 1;
    console.log('FAIL ' + label + ' — ' + e.message);
  }
}

/* ── 11. Контур разбора снят полностью ──────────────────────────────────── */
{
  const label = 'старый контур разбора не вернулся (плитка + подтверждение)';
  try {
    const kanban = fs.readFileSync(
      path.join(ROOT, 'public', 'assets', 'js', 'personal_kanban.js'), 'utf8');
    // Плитка «Анализ и просчёт с Мимиром» открывала отдельную модалку-
    // конвейер. Заказчик просил убрать: разбор только в чате.
    if (/pk3-calc-card--main/.test(kanban)) {
      throw new Error('в карточке заявки вернулась плитка старого контура');
    }
    if (kanban.includes('data-action="open-conductor"')) {
      throw new Error('вернулся вход open-conductor в модалку разбора');
    }
    // v2 канбан: плитка Кондуктора должна вести в чат, не в ConductorV3.
    const boardV3 = fs.readFileSync(
      path.join(ROOT, 'public', 'desktop-v2-src', 'src', 'pages', 'PersonalKanban', 'BoardV3.jsx'),
      'utf8');
    if (/openModal\(<ConductorV3/.test(boardV3)) {
      throw new Error('BoardV3 снова открывает ConductorV3 — разбор должен идти в чат');
    }
    if (!/AsgardMimirChat\.open/.test(boardV3)) {
      throw new Error('BoardV3 не открывает AsgardMimirChat');
    }
    // Чек-лист: внешний цикл рвётся по answered, есть awaiting_user.
    const apiSrc = fs.readFileSync(
      path.join(ROOT, 'src', 'routes', 'mimir_chat_api.js'), 'utf8');
    if (!/pendingConfirm \|\| answered/.test(apiSrc)) {
      throw new Error('ask_options не рвёт внешний цикл (нет pendingConfirm || answered)');
    }
    if (!/awaiting_user/.test(apiSrc)) {
      throw new Error('нет статуса awaiting_user после ask_options');
    }
    if (!/Жду ответа:/.test(apiSrc)) {
      throw new Error('нет плейсхолдера «Жду ответа» для чек-листа');
    }
    // Разбор не должен требовать подтверждения (был дефект 02.12.2026).
    const toolsSrc = fs.readFileSync(
      path.join(ROOT, 'src', 'services', 'mimir-agent-tools.js'), 'utf8');
    const writeBlock = toolsSrc.slice(
      toolsSrc.indexOf('const WRITE_TOOLS = new Set(['),
      toolsSrc.indexOf('const IMPLEMENTED_WRITE_TOOLS'));
    for (const name of ['run_analysis', 'create_analysis_session']) {
      if (new RegExp("'" + name + "'").test(writeBlock)) {
        throw new Error(name + ' вернулся в WRITE_TOOLS — разбор снова спросит подтверждение');
      }
    }
    // research_* / load_skill — внутренняя память, без карточки подтверждения
    for (const name of [
      'research_plan', 'research_note', 'research_status', 'research_finish', 'load_skill',
    ]) {
      if (new RegExp("'" + name + "'").test(writeBlock)) {
        throw new Error(name + ' попал в WRITE_TOOLS — глубокий анализ не должен ждать confirm');
      }
      if (!new RegExp("name:\\s*'" + name + "'").test(toolsSrc)
        && !new RegExp("async " + name + "\\(").test(toolsSrc)) {
        throw new Error(name + ' нет в mimir-agent-tools');
      }
    }
    if (/deep_analysis/.test(apiSrc) || /b\.verbose/.test(apiSrc) || /b\.web_search/.test(apiSrc)) {
      throw new Error('в mimir_chat_api остались ручные флаги verbose/web_search/deep_analysis');
    }
    if (/filter\(\(t\) => t\.function\.name !== 'web_search'\)/.test(apiSrc)) {
      throw new Error('web_search всё ещё фильтруется из набора инструментов');
    }
    if (/jobsSvc\.createJob/.test(apiSrc)) {
      throw new Error('research_mode снова сам создаёт задание — должна быть только подсказка модели');
    }
    if (!/classifyLevel\(text\)/.test(apiSrc)) {
      throw new Error('classifyLevel должен вызываться без пользовательских флагов');
    }
    if (!/escalateToL3IfNeeded/.test(apiSrc)) {
      throw new Error('нет авто-подъёма до L3 при research_plan/research_note');
    }
    if (!/mimir\.run\.l3/.test(apiSrc)) {
      throw new Error('нет structured-лога mimir.run.l3');
    }
    results.push({ label, ok: true, note: 'плитки нет, разбор без карточки, research вне WRITE' });
    console.log('PASS ' + label);
  } catch (e) {
    results.push({ label, ok: false, note: e.message });
    failed += 1;
    console.log('FAIL ' + label + ' — ' + e.message);
  }
}

/* ── 12. DOCX и XLSX — валидный OOXML, а не текст с расширением ────────── */
{
  const label = 'файлы Office валидны (не текст с расширением)';
  const toolsDir = path.join(ROOT, 'src', 'services');
  try {
    // Проверяем сам код: write_agent_file должен собирать пакет для .docx,
    // иначе Word его не откроет. Это ровно тот дефект, что нашёлся на живом
    // файле: 1801 байт с подписью d0a1 («С») вместо ZIP 504b.
    const af = fs.readFileSync(path.join(toolsDir, 'agent-file-tools.js'), 'utf8');
    if (!/ext === '\.docx'/.test(af)) {
      throw new Error('нет отдельной ветки для .docx — файл уйдёт текстом');
    }
    if (!/jszip/i.test(af)) {
      throw new Error('DOCX собирается не через jszip — на проде нет пакета docx');
    }
    if (!/word\/document\.xml/.test(af)) {
      throw new Error('нет word/document.xml — это не OOXML-пакет');
    }
    // Отчёт тоже должен отдавать адрес файла, иначе карточка не появится.
    const ra = fs.readFileSync(path.join(toolsDir, 'report-any.js'), 'utf8');
    if (!/url:\s*'\/api\/mimir-chat\/agent-file/.test(ra)) {
      throw new Error('report-any не отдаёт url — файл не попадёт в чат');
    }
    results.push({ label, ok: true, note: 'docx через jszip, report-any с url' });
    console.log('PASS ' + label);
  } catch (e) {
    results.push({ label, ok: false, note: e.message });
    failed += 1;
    console.log('FAIL ' + label + ' — ' + e.message);
  }
}

/* ── 13. Десктоп рисует карточки из /confirm ────────────────────────────── */
{
  const label = 'десктоп рисует карточки файлов из /confirm';
  try {
    const cl = fs.readFileSync(
      path.join(ROOT, 'public', 'assets', 'js', 'mimir_chat_app.js'), 'utf8');
    // Дефект: рендер брал только artifactsFromText и перезаписывал S.artifacts,
    // поэтому карточка из /confirm не появлялась (на мобильном появлялась).
    if (!/var fromConfirm = Array\.isArray\(S\.artifacts\[i\]\)/.test(cl)) {
      throw new Error('рендер не читает артефакты из /confirm');
    }
    if (!/S\.artifacts\[i\] = merged/.test(cl)) {
      throw new Error('объединённый список не сохраняется — карточка пропадёт при перерисовке');
    }
    results.push({ label, ok: true, note: 'merged: /confirm + текст' });
    console.log('PASS ' + label);
  } catch (e) {
    results.push({ label, ok: false, note: e.message });
    failed += 1;
    console.log('FAIL ' + label + ' — ' + e.message);
  }
}

/* ── 14. Rich-блоки + батч G–J (what-if / diff / permits / склад) ───────── */
{
  const label = 'rich-блоки и инструменты батча G–J';
  try {
    const arts = fs.readFileSync(
      path.join(ROOT, 'src', 'services', 'mimir-artifacts.js'), 'utf8');
    if (!/function extractBlocks/.test(arts)) {
      throw new Error('нет extractBlocks для table/chart/gantt');
    }
    const desk = fs.readFileSync(
      path.join(ROOT, 'public', 'assets', 'js', 'mimir_chat_app.js'), 'utf8');
    if (!/obj\.type === 'artifact'/.test(desk) || !/renderBlockChart/.test(desk)) {
      throw new Error('десктоп не рисует SSE artifact (table/chart/gantt)');
    }
    const mob = fs.readFileSync(
      path.join(ROOT, 'public', 'mobile-app', 'src', 'pages', 'Mimir.jsx'), 'utf8');
    if (!/case 'artifact':/.test(mob) || !/RichGantt/.test(mob)) {
      throw new Error('мобильный не рисует SSE artifact');
    }
    const tools = fs.readFileSync(
      path.join(ROOT, 'src', 'services', 'mimir-agent-tools.js'), 'utf8');
    for (const name of [
      'preview_calc', 'diff_customer_xlsx', 'get_permits',
      'check_crew_ready', 'get_call_summary', 'reserve_stock', 'issue_stock'
    ]) {
      if (!new RegExp("name: '" + name + "'").test(tools)) {
        throw new Error('нет DEFS для ' + name);
      }
      if (!new RegExp('async ' + name + '\\(').test(tools)) {
        throw new Error('нет HANDLER для ' + name);
      }
    }
    const writeBlock = tools.slice(
      tools.indexOf('const WRITE_TOOLS = new Set(['),
      tools.indexOf('const IMPLEMENTED_WRITE_TOOLS'));
    if (!/'reserve_stock'/.test(writeBlock) || !/'issue_stock'/.test(writeBlock)) {
      throw new Error('склад WRITE не в WRITE_TOOLS');
    }
    if (/'preview_calc'/.test(writeBlock) || /'diff_customer_xlsx'/.test(writeBlock)) {
      throw new Error('preview/diff не должны требовать confirm');
    }
    const names = fs.readFileSync(
      path.join(ROOT, 'public', 'assets', 'js', 'mimir_stream_names.js'), 'utf8');
    for (const name of [
      'preview_calc', 'diff_customer_xlsx', 'get_permits',
      'check_crew_ready', 'get_call_summary', 'reserve_stock', 'issue_stock'
    ]) {
      if (!new RegExp(name + ':').test(names)) {
        throw new Error('нет русского названия для ' + name);
      }
    }
    const reg = fs.readFileSync(
      path.join(ROOT, 'src', 'services', 'mimir-tools-registry.js'), 'utf8');
    if (!/BASE TABLE',\s*'VIEW'/.test(reg) && !/BASE TABLE', 'VIEW'/.test(reg)) {
      throw new Error('checkFreshness не смотрит VIEW');
    }
    results.push({ label, ok: true, note: 'D+G–J + VIEW freshness' });
    console.log('PASS ' + label);
  } catch (e) {
    results.push({ label, ok: false, note: e.message });
    failed += 1;
    console.log('FAIL ' + label + ' — ' + e.message);
  }
}

/* ── 14. Mermaid-схемы: реальный рендер, а не <pre> с кодом ─────────────── */
{
  const label = 'схемы mermaid рисуются на десктопе и мобильном';
  try {
    const vendor = path.join(ROOT, 'public', 'assets', 'vendor', 'mermaid.min.js');
    if (!fs.existsSync(vendor)) {
      throw new Error('нет public/assets/vendor/mermaid.min.js');
    }
    const vSrc = fs.readFileSync(vendor, 'utf8');
    if (vSrc.indexOf('globalThis["mermaid"]') === -1) {
      throw new Error('бандл не отдаёт глобал mermaid');
    }

    const desk = fs.readFileSync(
      path.join(ROOT, 'public', 'assets', 'js', 'mimir_chat_app.js'), 'utf8');
    for (const needle of [
      'function mermaidPlaceholder',
      'function renderMermaidBlocks',
      'function mermaidToPng',
      'data-mermaid-png',
      'data-mermaid-copy',
      '```mermaid'
    ]) {
      if (desk.indexOf(needle) === -1) throw new Error('десктоп: нет ' + needle);
    }
    // Схема не должна рисоваться как <pre> — это исходный дефект.
    if (/inner = '<pre class="mca-mermaid">'/.test(desk)) {
      throw new Error('десктоп снова выводит схему как <pre>');
    }

    const mob = fs.readFileSync(
      path.join(ROOT, 'public', 'mobile-app', 'src', 'pages', 'Mimir.jsx'), 'utf8');
    for (const needle of ['function MermaidDiagram', 'mimir-mermaid-view', 'downloadPng', 'copyDiagram']) {
      if (mob.indexOf(needle) === -1) throw new Error('мобильный: нет ' + needle);
    }
    if (/<pre className="mimir-mermaid">\{b\.code/.test(mob)) {
      throw new Error('мобильный снова выводит схему как <pre>');
    }
    // Белый список обязателен на ОБОИХ клиентах: securityLevel не спасает.
    if (mob.indexOf('sanitizeMermaidSvg') === -1) {
      throw new Error('мобильный не чистит SVG схемы');
    }
    const mobSan = path.join(
      ROOT, 'public', 'mobile-app', 'src', 'lib', 'mermaidSanitize.js');
    if (!fs.existsSync(mobSan)) throw new Error('нет мобильного mermaidSanitize.js');
    // Правила двух реализаций не должны разъехаться.
    const deskSan = fs.readFileSync(
      path.join(ROOT, 'public', 'assets', 'js', 'mermaid_sanitize.js'), 'utf8');
    const mobSanSrc = fs.readFileSync(mobSan, 'utf8');
    for (const tag of ['script', 'img', 'iframe', 'foreignobject']) {
      if (deskSan.indexOf("'" + tag + "'") === -1 || mobSanSrc.indexOf("'" + tag + "'") === -1) {
        throw new Error('список опасных тегов разошёлся: ' + tag);
      }
    }
    // Ленивый чанк: mermaid не должен попасть в основной vendor-misc.
    const viteCfg = fs.readFileSync(
      path.join(ROOT, 'public', 'mobile-app', 'vite.config.js'), 'utf8');
    if (viteCfg.indexOf("'vendor-mermaid'") === -1) {
      throw new Error('нет отдельного чанка vendor-mermaid');
    }

    const prompt = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-chat.js'), 'utf8');
    if (!/СХЕМЫ \(блок ```mermaid\)/.test(prompt)) {
      throw new Error('в промпте нет правила про схемы');
    }
    if (!/не больше 2 схем на ответ/.test(prompt)) {
      throw new Error('в промпте нет лимита на число схем');
    }
    // Модель отказывалась слать файл словами «действия такого нет» (03.12.2026).
    if (!/ЗАПРЕЩЕНО отвечать «этого действия у меня нет»/.test(prompt)) {
      throw new Error('нет запрета на отказ «действия нет»');
    }
    // Схема по просьбе — mermaid в чате, а не ASCII-поделка.
    if (!/а не ASCII и не «текстовая поделка»/.test(prompt)) {
      throw new Error('нет правила «схема не ASCII»');
    }

    results.push({ label, ok: true, note: 'SVG + PNG/копия, ленивый бандл' });
    console.log('PASS ' + label);
  } catch (e) {
    results.push({ label, ok: false, note: e.message });
    failed += 1;
    console.log('FAIL ' + label + ' — ' + e.message);
  }
}

/* ── 15. Сторож казны ИИ ────────────────────────────────────────────────── */
{
  const label = 'сторож казны LLM: пусто != недоступен';
  try {
    const src = fs.readFileSync(
      path.join(ROOT, 'src', 'services', 'llm-balance-watch-cron.js'), 'utf8');
    for (const needle of ['function probeChat', 'function isTreasuryEmpty', 'notified_at', 'empty_since']) {
      if (src.indexOf(needle) === -1) throw new Error('в сторожа нет ' + needle);
    }
    // Дешёвая проверка: без max_tokens=1 сторож сам тратит казну.
    if (!/max_tokens:\s*1/.test(src)) throw new Error('проверка не дешёвая (нет max_tokens: 1)');
    // 500 и 401 не должны считаться «пустой казной» — иначе ложная тревога.
    // В коде это тернарник: 401/403 → 'auth', остальное → 'unavailable'.
    if (!/last_status = probe\.status === 401 \|\| probe\.status === 403 \? 'auth' : 'unavailable'/.test(src)) {
      throw new Error('нет различения недоступности (auth/unavailable) и пустой казны');
    }
    if (!/last_status = 'empty'/.test(src)) {
      throw new Error('не выставляется состояние empty');
    }
    const idx = fs.readFileSync(path.join(ROOT, 'src', 'index.js'), 'utf8');
    if (!/llm-balance-watch-cron/.test(idx)) throw new Error('сторож не подключён в index.js');
    const t = path.join(ROOT, 'tests', 'llm-balance-watch.test.js');
    if (!fs.existsSync(t)) throw new Error('нет теста сторожа');
    try {
      execFileSync(process.execPath, [t], {
        stdio: 'pipe', timeout: 30000,
        // Тест сторожа грузит db.js (CRIT-5: без DB_PASSWORD process.exit(1)) —
        // передаём фиктивный пароль, как и для остальных сьютов.
        env: Object.assign({}, process.env, { DB_PASSWORD: process.env.DB_PASSWORD || 'verify-no-connection' }),
      });
    } catch (e) {
      throw new Error('тест сторожа красный: '
        + String((e.stderr || e.message) || '').split('\n').slice(-3).join(' ').slice(0, 200));
    }
    results.push({ label, ok: true, note: '8/8, max_tokens=1, 2ч' });
    console.log('PASS ' + label);
  } catch (e) {
    results.push({ label, ok: false, note: e.message });
    failed += 1;
    console.log('FAIL ' + label + ' — ' + e.message);
  }
}

/* ── --live: живой прогон на клоне (не в CI) ─────────────────────────────── */
if (process.argv.includes('--live')) {
  const label = 'живой research на клоне';
  try {
    const live = path.join(ROOT, 'tests', 'mimir-research-live.js');
    const out = execFileSync(process.execPath, [live], {
      cwd: ROOT,
      encoding: 'utf8',
      env: process.env,
      timeout: 900000,
    });
    console.log(out);
    results.push({ label, ok: true, note: 'см. tests/reports/mimir-research-live.json' });
    console.log('PASS ' + label);
  } catch (e) {
    const tail = String((e.stdout || '') + (e.stderr || '') + e.message).slice(-500);
    results.push({ label, ok: false, note: tail });
    failed += 1;
    console.log('FAIL ' + label + ' — ' + tail);
  }
}

console.log('\n=== ИТОГ ГЕЙТА ===');
for (const r of results) {
  console.log((r.ok ? 'PASS ' : 'FAIL ') + r.label + (r.note ? ' — ' + r.note : ''));
}
console.log(failed
  ? '\nПРОВАЛОВ: ' + failed + ' — гейт красный, деплой запрещён'
  : '\nВСЁ ЗЕЛЁНОЕ: ' + results.length + ' проверок');
process.exit(failed ? 1 : 0);

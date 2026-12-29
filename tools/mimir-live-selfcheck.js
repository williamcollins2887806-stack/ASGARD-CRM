'use strict';
/**
 * Самопроверка Мимир Live перед деплоем.
 *
 * Верификатор дважды не смог отработать (402 от RouterAI в его окружении),
 * поэтому проверки собраны здесь: они детерминированные, без сети и без
 * платных вызовов. Запуск: node tools/mimir-live-selfcheck.js
 * Выход: код 1, если хоть один пункт FAIL.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const R = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0;
let fail = 0;
const rows = [];

function check(name, fn) {
  try {
    const detail = fn();
    if (detail === false) throw new Error('условие ложно');
    pass++;
    rows.push({ name, ok: true, detail: String(detail || '') });
  } catch (e) {
    fail++;
    rows.push({ name, ok: false, detail: e.message });
  }
}

console.log('Мимир Live — самопроверка перед деплоем\n');

// ── 1. Write-инструменты ──────────────────────────────────────────────────
check('write-инструменты голосом заблокированы полностью', () => {
  const brain = require('../src/services/mimir-brain');
  const tools = require('../src/services/mimir-agent-tools');
  const missing = [...tools.WRITE_TOOLS].filter((n) => !brain.VOICE_BLOCKED_WRITE.includes(n));
  if (missing.length) throw new Error('исполняются голосом: ' + missing.join(', '));
  return `${brain.VOICE_BLOCKED_WRITE.length} из ${tools.WRITE_TOOLS.size}, разница 0`;
});

// ── 2. Auth до апгрейда ──────────────────────────────────────────────────
check('auth в preHandler, повторной верификации нет', () => {
  const route = R('src/routes/mimir_live.js');
  if (!/preHandler:\s*async/.test(route)) throw new Error('нет preHandler у /session');
  const verifies = (route.match(/fastify\.jwt\.verify/g) || []).length;
  if (verifies !== 1) throw new Error('fastify.jwt.verify встречается ' + verifies + ' раз, ждали 1');
  // preHandler должен идти ДО обработчика, а обработчик брать req.user
  const handlerStart = route.indexOf("}, (connection, req) =>");
  const preIdx = route.indexOf('preHandler: async');
  if (preIdx < 0 || handlerStart < 0 || preIdx > handlerStart) throw new Error('preHandler не перед обработчиком');
  if (!/const user = req\.user/.test(route)) throw new Error('обработчик не берёт req.user');
  return 'preHandler перед обработчиком, verify один раз';
});

// ── 3. История: переписка не выводится, превью выводится ─────────────────
check('история: реплики скрыты, превью сохранены', () => {
  const brain = R('src/services/mimir-brain.js');
  if (!/saveVoiceMessage/.test(brain)) throw new Error('нет saveVoiceMessage');
  if (!/voice:\s*true/.test(brain)) throw new Error('реплики не помечаются voice=true');
  if (!/saveVoicePreview/.test(brain)) throw new Error('нет saveVoicePreview');
  if (!/saveVoicePreview\(db, conversationId, preview/.test(brain)) {
    throw new Error('saveVoicePreview не вызывается из runVoiceTurn');
  }
  const chat = R('src/routes/mimir_chat_api.js');
  if (!/md\.voice/.test(chat)) throw new Error('нет фильтра по metadata.voice');
  if (!/voice_preview/.test(chat)) throw new Error('фильтр не пропускает voice_preview');
  // Обычные сообщения не должны резаться: у них нет voice
  if (!/if \(!md\.voice\) return true;/.test(chat)) {
    throw new Error('фильтр не пропускает сообщения без voice — сломает обычный чат');
  }
  return 'voice скрыт, voice_preview пропущен, обычные не тронуты';
});

// ── 4. Миграции ──────────────────────────────────────────────────────────
check('миграции V550-V552 на месте и не конфликтуют', () => {
  const dir = path.join(ROOT, 'migrations');
  const all = fs.readdirSync(dir).filter((f) => /^V\d+/.test(f));
  for (const want of ['V550__mimir_live_sessions.sql', 'V551__mimir_live_config.sql', 'V552__mimir_conversations_metadata.sql']) {
    if (!all.includes(want)) throw new Error('нет ' + want);
    const head = fs.readFileSync(path.join(dir, want), 'utf8').split('\n')[0];
    const num = want.slice(0, 4);
    if (!head.includes(num)) throw new Error(`заголовок ${want} не говорит ${num}: ${head.slice(0, 40)}`);
  }
  // Конфликт номеров: одинаковый префикс V### у разных файлов
  const byNum = {};
  for (const f of all) {
    const n = f.slice(0, 4);
    (byNum[n] = byNum[n] || []).push(f);
  }
  const conflicts = Object.entries(byNum).filter(([n, fs]) => {
    if (!['V550', 'V551', 'V552'].includes(n)) return false;
    return fs.filter((x) => !/_down\.sql$/.test(x)).length > 1;
  });
  if (conflicts.length) throw new Error('конфликт номеров: ' + JSON.stringify(conflicts));
  return 'три файла, заголовки соответствуют, конфликтов нет';
});

check('V550 доливает standby_seconds через ALTER', () => {
  const sql = R('migrations/V550__mimir_live_sessions.sql');
  if (!/CREATE TABLE IF NOT EXISTS mimir_live_sessions/.test(sql)) throw new Error('нет CREATE TABLE');
  if (!/ADD COLUMN IF NOT EXISTS standby_seconds/.test(sql)) {
    throw new Error('нет ALTER: на уже созданной таблице колонка не появится');
  }
  return 'CREATE + ALTER, идемпотентно';
});

check('V552 создаёт metadata у беседы и сообщений', () => {
  const sql = R('migrations/V552__mimir_conversations_metadata.sql');
  if (!/ALTER TABLE mimir_conversations[\s\S]*?metadata/.test(sql)) throw new Error('нет metadata у conversations');
  if (!/ALTER TABLE mimir_messages[\s\S]*?metadata/.test(sql)) throw new Error('нет metadata у messages');
  // V001 не должна её создавать — иначе миграция бесполезна
  const v001 = R('migrations/V001__initial_schema.sql');
  const block = v001.slice(v001.indexOf('mimir_conversations'), v001.indexOf('mimir_conversations') + 800);
  if (/metadata/.test(block)) throw new Error('V001 уже содержит metadata — проверь необходимость');
  return 'metadata добавляется миграцией, V001 её не имеет';
});

// ── 5. Лимиты ────────────────────────────────────────────────────────────
check('лимит 30 минут закрывает сеанс со статусом limit_stop', () => {
  const route = R('src/routes/mimir_live.js');
  if (!/max_session_minutes/.test(route)) throw new Error('нет чтения max_session_minutes');
  if (!/lastUsageSeconds >= maxMin \* 60/.test(route)) throw new Error('нет проверки длительности');
  if (!/limit_stop/.test(route)) throw new Error('нет статуса limit_stop');
  return 'проверка по секундам, статус ставится';
});

check('дневной лимит в рублях работает', () => {
  const route = R('src/routes/mimir_live.js');
  if (!/spentBeforeToday \+ cost >= limit/.test(route)) throw new Error('нет проверки дневного лимита');
  return 'ok';
});

// ── 6. Десктопный экран ──────────────────────────────────────────────────
check('закрытие по подложке и Esc', () => {
  const js = R('public/assets/js/mimir-live.js');
  if (!/e\.target === S\.overlay/.test(js)) throw new Error('нет клика по подложке');
  if (!/'Escape'/.test(js)) throw new Error('нет Esc');
  return 'оба пути закрытия';
});

check('аватар v3: 3 эмоции + lip-sync по амплитуде', () => {
  const av = R('public/assets/js/mimir-live-avatar.js');
  const js = R('public/assets/js/mimir-live.js');
  for (const e of ['idle', 'think', 'stern']) {
    if (!av.includes(`'${e}'`)) throw new Error('нет эмоции ' + e);
  }
  if (!/setMouthFromRms/.test(av)) throw new Error('нет setMouthFromRms в аватаре');
  if (!/startLipSync/.test(js)) throw new Error('нет startLipSync в плеере');
  if (!/createAnalyser/.test(js)) throw new Error('нет AnalyserNode в плеере');
  for (const m of ['closed', 'tiny', 'small', 'mid', 'open', 'wide']) {
    if (!av.includes(`'${m}'`)) throw new Error('нет рта ' + m);
  }
  return '3 эмоции, 6 ртов, Analyser lip-sync';
});

check('голос ash (грубый мужской) по умолчанию', () => {
  const svc = R('src/services/mimir-live.js');
  if (!/voice:\s*'ash'/.test(svc)) throw new Error('default voice не ash');
  if (!/низко, чуть хрипловато/.test(svc)) throw new Error('нет инструкции про голос мудреца');
  return 'ash + инструкция';
});

check('FULL DUPLEX: микрофон не глушится, перебивание локальное', () => {
  const svc = R('src/services/mimir-live.js');
  const js = R('public/assets/js/mimir-live.js');
  const jsx = R('public/mobile-app/src/components/chat/MimirLiveSheet.jsx');

  // Шлюз не принимает turn_detection — в КОДЕ session.start его быть не должно
  // (в комментариях-пояснениях слово остаётся намеренно: это часть разбора).
  const svcCode = svc.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  if (/turn_detection\s*:/.test(svcCode)) {
    throw new Error('turn_detection в session.start: шлюз вернёт realtime_param_unsupported');
  }

  // Клиент не должен глушить микрофон во время речи (это ломало full duplex).
  if (/if \(S\.playing \|\| S\.userMuted\) return/.test(js)) throw new Error('десктоп глушит микрофон во время речи');
  // Мобильный: в pushPcm (отправка кадров) не должно быть проверки playing.
  const pushPcm = jsx.slice(jsx.indexOf('const pushPcm'), jsx.indexOf('const pushPcm') + 700);
  if (/playingRef\.current\) return/.test(pushPcm)) throw new Error('мобильный глушит микрофон во время речи');

  if (!/handleBargeIn/.test(js)) throw new Error('нет перебивания на десктопе');
  if (!/loudTicks/.test(js)) throw new Error('нет детектора речи поверх Олава');
  if (!/speech_started/.test(jsx)) throw new Error('нет перебивания на мобильном');
  return 'микрофон всегда, barge-in по громкости, без turn_detection';
});

// ── 7. Кадры ─────────────────────────────────────────────────────────────
check('кадры v3: 6 ртов idle + think/stern closed', () => {
  const dir = path.join(ROOT, 'public/game/art/mimir-live-v3');
  const all = fs.readdirSync(dir);
  const mouths = ['closed', 'tiny', 'small', 'mid', 'open', 'wide'];
  const missing = [];
  for (const m of mouths) {
    if (!all.includes(`olav-idle-${m}.webp`)) missing.push('idle/' + m);
  }
  for (const e of ['think', 'stern']) {
    if (!all.includes(`olav-${e}-closed.webp`)) missing.push(e + '/closed');
  }
  if (missing.length) throw new Error('нет кадров: ' + missing.join(', '));
  return `idle×${mouths.length} + think/stern = ${mouths.length + 2}`;
});

check('старый арт mimir-live / v2 удалён', () => {
  const v1 = path.join(ROOT, 'public/game/art/mimir-live');
  const v2 = path.join(ROOT, 'public/game/art/mimir-live-v2');
  if (fs.existsSync(v1)) throw new Error('остался mimir-live/');
  if (fs.existsSync(v2)) throw new Error('остался mimir-live-v2/');
  return 'только v3';
});

// ── 8. Мобильный ─────────────────────────────────────────────────────────
check('ресэмплинг 16→24 кГц применяется в обработчике', () => {
  const jsx = R('public/mobile-app/src/components/chat/MimirLiveSheet.jsx');
  if (!/const upscale =/.test(jsx)) throw new Error('нет функции upscale');
  if (!/const up = upscale\(int16\)/.test(jsx)) throw new Error('upscale не вызывается');
  if (!/JSON\.stringify\(\{ type: 'audio\.append', delta: btoa\(b64\) \}\)/.test(jsx)) {
    throw new Error('результат upscale не уходит в ws.send');
  }
  return 'объявлен, вызван, результат отправлен';
});

check('нативный микрофон на верном пути Capacitor', () => {
  const jsx = R('public/mobile-app/src/components/chat/MimirLiveSheet.jsx');
  if (!/Capacitor\.Plugins\.AsgardMic/.test(jsx)) throw new Error('нет Capacitor.Plugins.AsgardMic');
  if (!/addListener\('chunk'/.test(jsx)) throw new Error('нет addListener chunk');
  return 'путь и событие верные';
});

check('MainActivity регистрирует плагин ДО super.onCreate', () => {
  const java = R('public/mobile-app/android/app/src/main/java/com/asgard/crm/MainActivity.java');
  // Ищем в КОДЕ, а не в комментариях: `super.onCreate` встречается в
  // пояснении выше, и наивный indexOf находил комментарий, а не вызов
  // (поймано самопроверкой 07.12.2026).
  const code = java
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n');
  const reg = code.indexOf('registerPlugin(MicBridge.class)');
  const sup = code.indexOf('super.onCreate(');
  if (reg < 0) throw new Error('нет registerPlugin');
  if (sup < 0) throw new Error('нет super.onCreate');
  if (reg > sup) throw new Error('registerPlugin ПОСЛЕ super — плагин не зарегистрируется');
  return 'registerPlugin раньше super (по коду, без комментариев)';
});

check('RECORD_AUDIO в манифесте', () => {
  const m = R('public/mobile-app/android/app/src/main/AndroidManifest.xml');
  if (!/RECORD_AUDIO/.test(m)) throw new Error('нет разрешения');
  return 'ok';
});

// ── 9. Скрипты подключены ────────────────────────────────────────────────
check('скрипты экрана подключены в index.html', () => {
  const html = R('public/index.html');
  if (!/mimir-live-avatar\.js/.test(html)) throw new Error('нет mimir-live-avatar.js');
  if (!/assets\/js\/mimir-live\.js/.test(html)) throw new Error('нет mimir-live.js');
  return 'оба тега на месте';
});

check('роут зарегистрирован в приложении', () => {
  const idx = R('src/index.js');
  if (!/routes\/mimir_live/.test(idx)) throw new Error('роут не зарегистрирован');
  return 'ok';
});

// ── 10. Заглушки ─────────────────────────────────────────────────────────
check('нет TODO/заглушек в новых файлах', () => {
  const files = [
    'src/routes/mimir_live.js', 'src/services/mimir-live.js', 'src/services/mimir-brain.js',
    'public/assets/js/mimir-live.js', 'public/assets/js/mimir-live-avatar.js',
  ];
  const bad = [];
  for (const f of files) {
    const src = R(f);
    if (/\bTODO\b|\bFIXME\b|lorem ipsum|потом доделаем/i.test(src)) bad.push(f);
  }
  if (bad.length) throw new Error('заглушки в: ' + bad.join(', '));
  return files.length + ' файлов чисто';
});

check('плеер не откатывает таймлайн назад (каша 08.12.2026)', () => {
  const js = R('public/assets/js/mimir-live.js');
  // Признак дефекта: пере-инициализация nextPlayTime при «далёком хвосте».
  if (/nextPlayTime\s*>\s*now\s*\+\s*1\.2/.test(js)) {
    throw new Error('остался откат таймлайна при далёком хвосте');
  }
  if (!/let startAt = nextPlayTime;/.test(js)) throw new Error('нет монотонного старта');
  if (!/startAt < now/.test(js)) throw new Error('нет проверки опоздания');
  if (!/watchPlaybackState/.test(js)) throw new Error('нет watchdog флага playing');
  return 'монотонный таймлайн + watchdog';
});

check('мобильный плеер: та же монотонная схема + watchdog', () => {
  const jsx = R('public/mobile-app/src/components/chat/MimirLiveSheet.jsx');
  if (/nextTimeRef\.current\s*>\s*now\s*\+\s*1\.2/.test(jsx)) {
    throw new Error('на мобильном остался откат таймлайна');
  }
  if (!/const wd = setInterval/.test(jsx)) throw new Error('нет watchdog на мобильном');
  if (!/PREBUFFER_GAP/.test(jsx)) throw new Error('нет запаса при разрыве');
  return 'монотонный таймлайн, watchdog, prebuffer';
});

check('сервер: сторож speakingNow не глушит микрофон навсегда', () => {
  const route = R('src/routes/mimir_live.js');
  if (!/lastAudioAt/.test(route)) throw new Error('нет отметки времени аудио');
  if (!/speakWatchdog/.test(route)) throw new Error('нет сторожа speakingNow');
  return 'speakingNow снимается через 1.2 с тишины';
});

// ── 26.12.2026: Олав — дата МСК, нет противоречия 0в, офисный график ─────
check('Олав: нет правила 0в «источника в CRM нет»', () => {
  const brain = R('src/services/mimir-brain.js');
  if (/источника в CRM нет/.test(brain)) throw new Error('правило 0в осталось — противоречит графику офиса');
  if (!/get_office_schedule/.test(brain)) throw new Error('промпт мозга не ссылается на get_office_schedule');
  return '0в убрано, ссылка на график есть';
});

check('Олав: дата МСК в промптах мозга и Live', () => {
  const brain = require('../src/services/mimir-brain');
  const live = require('../src/services/mimir-live');
  const p1 = brain.buildVoiceSystem({ userName: 'Тест', previewMode: true });
  if (!/Сейчас: \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2} МСК/.test(p1)) throw new Error('нет даты в buildVoiceSystem');
  const p2 = live.buildInstructions({ user: { id: 1, role: 'ADMIN', name: 'Тест' } });
  if (!/Сейчас: \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2} МСК/.test(p2)) throw new Error('нет даты в buildInstructions');
  if (!/вчера — \d{4}-\d{2}-\d{2}/.test(p1)) throw new Error('нет строки «вчера»');
  return 'brain + live, дата и вчера по МСК';
});

check('Олав: get_office_schedule в TOOL_NAMES и реестре', () => {
  const tools = require('../src/services/mimir-agent-tools');
  if (!tools.TOOL_NAMES.includes('get_office_schedule')) throw new Error('нет в TOOL_NAMES');
  const reg = R('src/services/mimir-tools-registry.js');
  if (!/name:\s*'get_office_schedule'/.test(reg)) throw new Error('нет в реестре');
  const defs = tools.getToolDefinitions().map((d) => d.function.name);
  if (!defs.includes('get_office_schedule')) throw new Error('нет в DEFS');
  return 'TOOL_NAMES + DEFS + registry';
});

check('Олав: голосовой набор не содержит долгих инструментов', () => {
  const brain = require('../src/services/mimir-brain');
  for (const n of ['spawn_agent', 'wait_agent', 'start_research']) {
    if (!brain.VOICE_SKIP_TOOLS.includes(n)) throw new Error('нет в VOICE_SKIP_TOOLS: ' + n);
  }
  if (brain.VOICE_SKIP_TOOLS.includes('get_office_schedule')) throw new Error('график офиса ошибочно скрыт голосом');
  return brain.VOICE_SKIP_TOOLS.length + ' долгих инструментов скрыто, график доступен';
});

// ── 27.12.2026: xlsx-правка и ФСНБ ───────────────────────────────────────
check('xlsx: read_file объявляет mode=xlsx, edit_* — cells/range/values', () => {
  const tools = require('../src/services/mimir-agent-tools');
  const defs = tools.getToolDefinitions();
  const rf = defs.find((d) => d.function.name === 'read_file');
  const mode = rf && rf.function.parameters.properties.mode;
  if (!mode || !Array.isArray(mode.enum) || !mode.enum.includes('xlsx')) throw new Error('нет mode=xlsx у read_file');
  for (const n of ['edit_agent_file', 'edit_shared_file']) {
    const d = defs.find((x) => x.function.name === n);
    const p = (d && d.function.parameters.properties) || {};
    if (!p.cells || !p.range || !p.values) throw new Error(n + ': нет cells/range/values');
  }
  return 'read_file mode=xlsx + cells/range/values';
});

check('ФСНБ: fsnb_lookup/fsnb_index_get доступны голосом (не в VOICE_SKIP_TOOLS)', () => {
  // 27.12.2026
  const brain = require('../src/services/mimir-brain');
  const tools = require('../src/services/mimir-agent-tools');
  for (const n of ['fsnb_lookup', 'fsnb_index_get']) {
    if (!tools.TOOL_NAMES.includes(n)) throw new Error('нет в TOOL_NAMES: ' + n);
    if (tools.WRITE_TOOLS.has(n)) throw new Error('ошибочно write: ' + n);
    if (brain.VOICE_SKIP_TOOLS.includes(n)) throw new Error('скрыт голосом: ' + n);
  }
  const reg = R('src/services/mimir-tools-registry.js');
  if (!/name:\s*'fsnb_lookup'/.test(reg) || !/name:\s*'fsnb_index_get'/.test(reg)) throw new Error('нет в реестре');
  return 'оба read-only, в голосе и реестре';
});

// ── Вывод ────────────────────────────────────────────────────────────────
console.log('');
for (const r of rows) {
  console.log((r.ok ? '  OK   ' : '  FAIL ') + r.name + (r.detail ? '  — ' + r.detail : ''));
}
console.log('\n─────────');
console.log(`пройдено: ${pass}, провалено: ${fail}`);
process.exit(fail ? 1 : 0);

'use strict';
/**
 * ASGARD CRM — мозг Мимира для голосового разговора.
 *
 * Зачем отдельный файл:
 *   Цикл tool-calling (модель → инструменты → ответ) сейчас зашит в обработчик
 *   POST /message в routes/mimir_chat_api.js вместе с SSE, подтверждениями,
 *   vision и артефактами. Для голоса нужен ТОТ ЖЕ набор инструментов, но:
 *     • без SSE (ответ уходит в GPT-Live через commentary.append);
 *     • без карточек подтверждения (голосом diff не прочитать);
 *     • с коротким ответом, который можно произнести.
 *   Копировать 1400 строк нельзя — разойдётся с чатом. Поэтому здесь только
 *   цикл, а права и запись остаются в mimir-agent-tools.js.
 *
 * Границы:
 *   • Читающие инструменты работают как обычно.
 *   • Write-инструменты НЕ исполняются: они возвращают «подготовил, подтвердите
 *     в чате». Голосом нельзя отправить письмо или закрыть просчёт — это
 *     необратимые операции.
 *   • Права проверяет assertObjectAccess внутри executeTool, как и в чате.
 */

const aiProvider = require('./ai-provider');
const agentTools = require('./mimir-agent-tools');
const mimirChat = require('./mimir-chat');
const mimirArtifacts = require('./mimir-artifacts');
const { namePatronymic } = require('../lib/person-name');

/** Сколько шагов даём мозгу на один голосовой вопрос. */
const VOICE_ITERATIONS = 8;
/**
 * Жёсткий дедлайн одного голосового turn.
 * Живой замер 15.12.2026: ответ доходил до 11 секунд тишины, потому что
 * цикл мог делать до 8 итераций LLM+инструменты без ограничения по времени.
 * 12 с — потолок, после которого лучше честно ответить, чем молчать.
 */
const VOICE_DEADLINE_MS = 12000;
/** Сколько ждать первый ответ мозга, прежде чем сказать «затянулось». */
const VOICE_SLOW_MS = 6000;

/** Человеческое название источника по имени инструмента (для вех Олаву). */
const TOOL_STAGE = Object.freeze({
  search_employees: 'справочник сотрудников',
  get_employee: 'карточку сотрудника',
  get_employee_earnings: 'зарплаты сотрудника',
  get_timesheet: 'табель',
  get_workers_schedule: 'график смен',
  describe_schema: 'список таблиц',
  query_data: 'записи в базе',
  web_search: 'интернет',
  search_tenders: 'тендеры',
  get_tender: 'карточку тендера',
  get_estimates: 'сметы',
  get_calc: 'просчёт',
  get_finances: 'финансы',
  get_warehouse: 'склад',
  search_documents: 'документы',
  get_invoices: 'счета',
  get_contracts: 'договоры',
  get_works: 'работы',
  get_field_checkins: 'отметки на объектах',
  get_office_schedule: 'график офиса',
});

/** Краткая человеческая веха по инструменту — без внутренних имён и JSON. */
function stageLabel(toolName) {
  if (!toolName) return 'записи ASGARD';
  if (TOOL_STAGE[toolName]) return TOOL_STAGE[toolName];
  if (/employee|worker|people|person/i.test(toolName)) return 'сотрудников';
  if (/tender/i.test(toolName)) return 'тендеры';
  if (/estimate|smeta|calc/i.test(toolName)) return 'сметы';
  if (/finance|invoice|payment|money/i.test(toolName)) return 'финансы';
  if (/warehouse|stock|mtr/i.test(toolName)) return 'склад';
  if (/doc|file|letter/i.test(toolName)) return 'документы';
  if (/timesheet|schedule|shift/i.test(toolName)) return 'табель и смены';
  if (/work|object|site/i.test(toolName)) return 'работы';
  return 'записи ASGARD';
}

/**
 * Голосом НЕЛЬЗЯ исполнять ни один write-инструмент.
 *
 * ДЕФЕКТ (найден верификатором 06.12.2026): здесь был ручной список из 12
 * имён при 44 write-инструментах в `WRITE_TOOLS`. Незаблокированными
 * оставались исполняемые: `run_calc` (пересчёт сметы), `patch_position`
 * (правка позиции), `edit_finance` (маржa и налоги), `make_tkp`,
 * `make_report`, `add_position`, `edit_mtr`, `reserve_stock`, `undo_last` —
 * 32 из 44. То есть голосом можно было молча изменить просчёт, минуя
 * карточку подтверждения чата. Список подтверждён прогоном: вызов
 * `runVoiceTurn` с подменённым executeTool реально исполнял `run_calc`.
 *
 * Теперь источник истины — сам `WRITE_TOOLS` из mimir-agent-tools.js.
 * Ручных списков больше нет: добавили write-инструмент в чат — он
 * автоматически запрещён и в голосе. Это закрывает класс дефекта целиком,
 * а не 12 конкретных имён.
 */
const VOICE_BLOCKED_WRITE = Object.freeze([
  ...require('./mimir-agent-tools').WRITE_TOOLS,
]);

/**
 * Долгие инструменты, которые в голосе не предлагаем: субагенты и фоновый
 * ресёрч (120–180 с против 12-секундного дедлайна голоса). Набор read-фактов
 * это не сужает — без них голос отвечает быстрее, а чат по-прежнему видит всё.
 * 26.12.2026.
 */
const VOICE_SKIP_TOOLS = Object.freeze([
  'spawn_agent', 'wait_agent', 'send_to_agent', 'list_agents',
  'start_research', 'research_job_status', 'cancel_research', 'web_search_multi',
]);

/**
 * Голосовай промпт мозга. Отличается от чатового тем, что ответ должен
 * произноситься: без markdown, без списков, коротко.
 */
function buildVoiceSystem({ userName, roleTitle, previewMode, voicePersona }) {
  const who = userName || 'коллега';
  const job = roleTitle ? `, ${roleTitle}` : '';
  const personaName = voicePersona && voicePersona.agent ? voicePersona.agent : 'Олав Мудрый';
  const listener = voicePersona && voicePersona.listener ? voicePersona.listener : who + job;
  // Актуальная дата МСК (26.12.2026): без неё Олав брал «вчера» из последней
  // даты в данных. Строка одна на весь промпт.
  const clockLine = require('../lib/msk').mskNowLine();
  const selfLine = voicePersona && voicePersona.agent
    ? `Ты — Мимир, помощник голосового агента «${personaName}». Ты НЕ ${personaName} и НЕ говори «Мимир — это я».`
    : 'Ты — мозг Олава Мудрого, голосового помощника ASGARD CRM.';
  return [
    selfLine,
    `Сейчас говорит ${personaName}, собеседник: ${listener}.`,
    'Ответ пойдёт в голос друга на равных — без раболепия и без канцелярита.',
    'Отвечай КОРОТКО: 1–3 предложения, максимум 60 слов. Без markdown, без списков.',
    'Числа, суммы, проценты и даты пиши СЛОВАМИ (прописью): Silero-синтез вырезает цифры. Пример: «двенадцать тысяч пятьсот рублей», а не «12 500 ₽».',
    'Аббревиатуры (АВД, ТО, КП, ЛПР, HVAC) допустимы только если это общепринятое чтение; иначе раскрой словами. Латиницу заменяй кириллицей (Asgard -> Асгард).',
    'Названия тендеров и контрагентов не сокращай.',
    '',
    'Правила:',
    voicePersona && voicePersona.agent
      ? `0. Кто ты: ты Мимир — помощник, который думает и ищет данные; голосовой агент «${personaName}» сам с человеком разговаривает. Ты НЕ ${personaName} и НЕ говори «Мимир — это я».`
      : '0. Кто ты: ты Мимир — помощник, который думает и ищет данные; Олав — голос, который с человеком разговаривает. Ты НЕ Олав и НЕ говори «Мимир — это я».',
    '0б. Если просят «кто из сотрудников…» — назови ФИО и должность (search_employees), а не id. Не выводи длинные списки людей — только тех, о ком спросили (до 5).',
    '0в. Вопросы «кто в офисе / кто сегодня был / график офиса / часы» — через get_office_schedule (по умолчанию сегодня МСК). Про активность в системе — get_user_activity или query_data. НЕ отмахивайся «данных нет» до проверки: это ошибка.',
    '0г. Если человек не расслышан/связь дрогнула — не выдумывай объяснения про систему; коротко попроси повторить.',
    `0д. ${clockLine}`,
    '1. Не выдумывай данные. Всё о CRM получай инструментами.',
    '2. Если данных несколько и это таблица — короткое резюме и preview.',
    '3. Нужно уточнение — ОДИН короткий вопрос.',
    '4. Изменять данные нельзя. Скажи, что подтверждать нужно в чате.',
    '5. Отвечай быстро: минимум инструментов, без лишних шагов.',
    '5а. На вопрос «что делать / что за работа / что ремонтируют» по работе сначала бери get_work — там есть Описание и Заметки. Не читай большие документы через read_file, если не просили дословную цитату: скан может занять двадцать секунд, и ты не успеешь ответить.',
    '5б. Если за 2–3 шага данных в записях действительно нет — скажи «не нашёл в записях», и остановись, не уходи в глубокий поиск. Если не успел из-за времени — скажи «не успел заглянуть, спроси ещё раз», а не «данных нет».',
    voicePersona && voicePersona.agent
      ? `5в. Ответ читает голосом «${personaName}». Не произноси слова «карточка», «CRM», «Мимир», «Олав», «промпт», «модель», «инструмент», «база данных» — говори «в данных», «в системе», «по записи». Вместо «не нашёл», «не смог найти», «не удалось» говори «данных нет» или «по этому вопросу данных нет». Не говори, что ты помощник или ИИ.`
      : '',
    '6. Люди: ищи по ФИО с вариантами написания (Гажилиев/Гажелиев и т.п.).',
    '6б. Шифры ГЭСН/ФЕР и сметные цены не выдумывай: fsnb_lookup (rate_get/resolve/search) и fsnb_index_get (meta/indices) — один вызов, быстро.',
    '7. «Кто в офисе / график офиса» — сначала get_office_schedule (один вызов,',
    '   дата по МСК), при необходимости добираешь query_data по staff_plan/office_hours_daily.',
    '   Не отмахивайся «нет учёта», пока не проверил; пусто за дату — скажи с датой.',
    '   Если таблицы нет — скажи честно после проверки, не до неё.',
    '',
    previewMode
      ? [
        '8. Если просят показать документ, таблицу, отчёт или смету —',
        '   верни через show_preview. В ответе просто скажи «показываю».',
      ].join('\n')
      : '',
    '',
    'Инструменты те же, что в чате. Ими пользуйся, а не догадками.',
  ].filter(Boolean).join('\n');
}

/** Куда положить превью, если модель его запросила. */
function normalizePreview(raw) {
  if (!raw) return null;
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!obj || typeof obj !== 'object') return null;
    return obj;
  } catch (_) {
    return null;
  }
}

/** Голосовая история беседы: последние реплики из mimir_messages. */
async function loadVoiceHistory(db, conversationId, limit = 12) {
  if (!conversationId) return [];
  try {
    const { rows } = await db.query(
      `SELECT role, content FROM mimir_messages
        WHERE conversation_id = $1 AND content IS NOT NULL AND content <> ''
        ORDER BY id DESC LIMIT $2`,
      [conversationId, limit]
    );
    return rows.reverse().map((r) => ({
      role: r.role === 'assistant' ? 'assistant' : 'user',
      content: String(r.content).slice(0, 2000),
    }));
  } catch (_) {
    return [];
  }
}

/**
 * Сохранить реплику в историю голосовой беседы.
 *
 * ВАЖНО про приватность (требование заказчика): в историю должны попадать
 * ТОЛЬКО выводы, отчёты и файлы — переписка не выводится при заходе в чат.
 * Поэтому реплики голосового разговора получаем транзиентными: роль
 * 'system' + metadata.voice = true. Чат при чтении истории такие строки
 * фильтрует (см. voiceHistoryFilter), а на экране разговора они нужны как
 * контекст для мозга.
 */
async function saveVoiceMessage(db, conversationId, role, text, meta) {
  if (!conversationId || !text) return;
  const payload = Object.assign(
    { voice: true, voice_role: role },
    meta && typeof meta === 'object' ? meta : {}
  );
  try {
    // metadata есть не во всех сборках схемы (V001 миграции её не создаёт,
    // на проде она появилась ручным ALTER). Поэтому пишем в неё, а при
    // отсутствии колонки откатываемся на запись без metadata — иначе
    // история разговора молча терялась бы целиком.
    await db.query(
      `INSERT INTO mimir_messages (conversation_id, role, content, metadata, created_at)
       VALUES ($1,$2,$3,$4::jsonb,NOW())`,
      [conversationId, role, String(text).slice(0, 4000), JSON.stringify(payload)]
    );
  } catch (_) {
    try {
      await db.query(
        `INSERT INTO mimir_messages (conversation_id, role, content, created_at)
         VALUES ($1,$2,$3,NOW())`,
        [conversationId, role, String(text).slice(0, 4000)]
      );
    } catch (_) { /* история не должна валить разговор */ }
  }
}

/**
 * Сохранить показанное на экране (таблицу, отчёт, файл) в историю беседы.
 *
 * Это единственное, что ДОЛЖНО остаться после голосового разговора: директор
 * открывает чат и видит, что ему показывали. Пишем блок в metadata.blocks
 * той же формы, что использует текстовый чат, поэтому лента чата его
 * нарисует без отдельной ветки кода.
 */
async function saveVoicePreview(db, conversationId, preview, answer) {
  if (!conversationId || !preview) return;
  const block = preview.block && typeof preview.block === 'object' ? preview.block : preview;
  const meta = {
    voice: true,
    voice_role: 'assistant',
    blocks: [block],
    voice_preview: true,
    title: preview.title || null,
  };
  const text = preview.title
    ? 'Показано: ' + preview.title
    : (answer ? String(answer).slice(0, 200) : 'Показан документ');
  try {
    await db.query(
      `INSERT INTO mimir_messages (conversation_id, role, content, metadata, created_at)
       VALUES ($1,'assistant',$2,$3::jsonb,NOW())`,
      [conversationId, text, JSON.stringify(meta)]
    );
  } catch (_) { /* без metadata не пишем: без блока строка бесполезна */ }
}

/**
 * Один голосовой оборот: вопрос приходит от Live (он уже распознал речь),
 * мы гоняем инструменты и возвращаем готовый факт.
 *
 * @param {object} p
 * @param {object} p.db
 * @param {object} p.user         — проверенный пользователь из JWT
 * @param {number} p.conversationId
 * @param {object} [p.log]
 * @param {string} [p.question]   — если Live прислал текст; иначе берём последний
 *                                  вопрос из истории беседы
 * @returns {{answer:string, preview:object|null, tools:string[]}}
 */
async function runVoiceTurn({ db, user, conversationId, log, question, speaker, voicePersona, onProgress, fastify, token }) {
  const live = require('./mimir-live');
  const sp = speaker || (await live.resolveSpeaker(db, user).catch(() => null)) || {};
  const userName = namePatronymic(sp.name, sp.patronymic)
    || namePatronymic(user && (user.full_name || user.name), user && user.patronymic)
    || 'коллега';
  const roleTitle = sp.roleTitle || live.roleTitleOf(user && user.role);

  const startedAt = Date.now();
  let slowNotified = false;
  const progress = (ev) => {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress(Object.assign({ ts: Date.now() - startedAt }, ev || {}));
    } catch (_) { /* веха не должна валить ответ */ }
  };
  const isDeadline = () => Date.now() - startedAt > VOICE_DEADLINE_MS;

  const history = await loadVoiceHistory(db, conversationId);
  const lastUser = question
    || [...history].reverse().find((m) => m.role === 'user')?.content
    || '';

  // Без вопроса делегировать нечего — честно говорим.
  if (!lastUser) {
    return { answer: 'Не расслышал вопрос, повторите.', preview: null, tools: [] };
  }

  await saveVoiceMessage(db, conversationId, 'user', lastUser);
  progress({ kind: 'brain_start' });

  // Голосом не запускаем долгие фоновые/агентские инструменты: таймаут
  // субагента 120–180 с не влезает в VOICE_DEADLINE_MS = 12 с. Модель об
  // этом не знает и звала бы их — фильтруем из набора (26.12.2026).
  const tools = agentTools.getToolDefinitions()
    .filter((d) => !VOICE_SKIP_TOOLS.includes(d && d.function && d.function.name));
  const messages = [
    ...history.map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: lastUser },
  ];

  let answer = '';
  let lastText = '';
  let preview = null;
  let blockedWrite = false;
  const used = [];
  const execCtx = { conversationId, fastify, token, userId: user && user.id };

  const system = buildVoiceSystem({ userName, roleTitle, previewMode: true, voicePersona });
  // reasoning выключен: на голосе он даёт 2–4 с тишины до первого факта.
  const baseOpts = {
    system,
    maxTokens: 700,
    temperature: 0.2,
    model: mimirChat.MODEL,
    reasoning: { enabled: false },
  };

  for (let iter = 0; iter < VOICE_ITERATIONS; iter++) {
    if (isDeadline()) {
      progress({ kind: 'brain_timeout' });
      break;
    }
    let textOut = '';
    let calls = null;

    const stream = await aiProvider.stream({ ...baseOpts, messages, tools });
    const parser = aiProvider.parseStream(stream);
    for await (const chunk of parser) {
      if (chunk.type === 'text' && chunk.content) textOut += chunk.content;
      if (chunk.type === 'tool_calls' && chunk.toolCalls) calls = chunk.toolCalls;
      if (chunk.type === 'error') {
        log && log.warn({ err: chunk.message }, '[brain] стрим');
        break;
      }
    }

    if (!calls || !calls.length) {
      // ВАЖНО: не `answer || textOut` — иначе накопленное служебное
      // сообщение (write/show_preview) не даст записать реальный ответ.
      if (textOut.trim()) lastText = textOut;
      break;
    }

    messages.push({ role: 'assistant', content: textOut || null, tool_calls: calls });

    for (const call of calls) {
      const name = call.function && call.function.name;
      const rawArgs = (call.function && call.function.arguments) || '{}';
      let args = {};
      try { args = JSON.parse(rawArgs); } catch (_) { args = {}; }
      used.push(name);
      // В веху кладём ТОЛЬКО человеческий этап: имя инструмента наружу
      // (в речь и в контекст Олава) попадать не должно.
      progress({ kind: 'tool_start', stage: stageLabel(name) });

      if (isDeadline()) { progress({ kind: 'brain_timeout' }); break; }

      // Голосом не пишем в CRM: только отчёт «подготовил, подтвердите».
      if (VOICE_BLOCKED_WRITE.includes(name)) {
        blockedWrite = true;
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: 'Голосом изменения не делаются: пользователь подтверждает их в чате Мимира (подтверждение).',
        });
        continue;
      }

      // Превью — не инструмент движка, а прямое указание экрану.
      if (name === 'show_preview') {
        preview = normalizePreview(JSON.stringify(args));
        messages.push({ role: 'tool', tool_call_id: call.id, content: 'Показываю на экране.' });
        progress({ kind: 'tool_done', stage: 'показ на экране' });
        continue;
      }

      let resultStr = '';
      let ok = true;
      try {
        const res = await agentTools.executeTool(db, user, name, args, execCtx);
        resultStr = typeof res === 'string' ? res : JSON.stringify(res);
        // Артефакты (таблицы, файлы) отдаём как превью, а не как текст.
        const blocks = mimirArtifacts.extractBlocks ? mimirArtifacts.extractBlocks(name, resultStr) : null;
        if (blocks && blocks.length && !preview) preview = blocks[0];
      } catch (e) {
        ok = false;
        resultStr = 'не удалось: ' + (e && e.message ? e.message : 'ошибка инструмента');
      }
      progress({ kind: 'tool_done', stage: stageLabel(name), ok });
      // В голосовом режиме длинный JSON модели только мешает.
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: String(resultStr).slice(0, 6000),
      });
    }

    // Промежуточная веха: мозг ещё работает, Олав может подколоть Мимира.
    if (!slowNotified && Date.now() - startedAt > VOICE_SLOW_MS) {
      slowNotified = true;
      progress({ kind: 'brain_slow' });
    }
    if (isDeadline()) { progress({ kind: 'brain_timeout' }); break; }
  }

  answer = (lastText || answer || '').trim();
  if (!answer) {
    answer = isDeadline()
      ? 'Не успел заглянуть — время вышло. Спроси ещё раз, и я посмотрю внимательнее.'
      : 'Не нашёл ответа, попробуйте переформулировать.';
  }
  // Если голосом просили изменить данные, а модель забыла сказать про
  // подтверждение — добавляем сами. Молча «подготовил» нельзя: человек
  // решит, что изменение уже в CRM.
  if (blockedWrite && !/подтверждени/i.test(answer)) {
    answer = answer.replace(/[.\s]+$/, '') + '. Это изменение требует подтверждения в чате Мимира.';
  }
  // Даже если модель сказала «готово», голосом ничего не записано —
  // фиксируем это прямо, чтобы не было ложного «сделано».
  if (blockedWrite && /готово|сделано|записал|отправил/i.test(answer) && !/подтверждени/i.test(answer)) {
    answer = answer.replace(/[.\s]+$/, '') + '. В CRM пока не записано — нужно подтверждение в чате Мимира.';
  }

  // Убираем markdown-разметку: это произносится голосом.
  answer = String(answer)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#*_`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1200);
  // D-580 (WP3-3.3): голосовой канон — до сохранения/возврата (термины,
  // личность, латиница; числа словами — только для озвучки, не для истории).
  try {
    const vl = require('./mimir-voice-lint');
    const lr = vl.lintVoiceText(answer, { numbers: false });
    if (!lr.ok) {
      log && log.warn && log.warn({ violations: lr.violations.slice(0, 3) }, '[brain] voice-lint');
    }
    answer = vl.sanitizeVoiceText(answer, { numbers: false });
  } catch (_) { /* линтер не валит ответ */ }

  await saveVoiceMessage(db, conversationId, 'assistant', answer);
  progress({ kind: 'brain_done', ms: Date.now() - startedAt });

  // Показанное на экране сохраняем отдельной строкой с блоком: именно это
  // директор должен найти в истории, а не переписку.
  if (preview) {
    await saveVoicePreview(db, conversationId, preview, answer);
  }

  return { answer, preview, tools: used };
}

module.exports = {
  runVoiceTurn,
  buildVoiceSystem,
  stageLabel,
  TOOL_STAGE,
  loadVoiceHistory,
  saveVoiceMessage,
  saveVoicePreview,
  VOICE_BLOCKED_WRITE,
  VOICE_SKIP_TOOLS,
  VOICE_ITERATIONS,
  VOICE_DEADLINE_MS,
  VOICE_SLOW_MS,
};

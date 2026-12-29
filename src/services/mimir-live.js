'use strict';
/**
 * ASGARD CRM — Мимир Live: голосовой разговор с Олавом.
 *
 * Что это:
 *   Серверный релей к GPT-Live (PlusVibe). Браузер не может открыть этот
 *   WebSocket сам: протокол требует заголовок Authorization, а из JS его
 *   выставить нельзя — ключ утёк бы в исходники страницы. Поэтому клиент
 *   подключается к нам с обычным JWT, а к шлюзу ходим мы, с ключом из settings.
 *
 * Как работает делегирование:
 *   Live-модель сама решает, когда отдать задачу нашему бэкенду, и присылает
 *   `session.delegation.created`. Мы НЕ пересылаем это клиенту как есть —
 *   вместо этого зовём мозг (DeepSeek + инструменты Мимира), а его ответ
 *   возвращаем в сессию через `session.commentary.append`. Проверено спайком
 *   tools/live-spike.js 06.12.2026: delegation_id = pvdel_1, target = client.
 *
 * Жёсткие правила:
 *   • delegation_id всегда строка. null даёт `invalid_value`, пустая строка —
 *     `Unknown delegation_id`. Поэтому append отправляем только внутри
 *     обработчика реального `session.delegation.created`.
 *   • Поле delegation.type принимает ТОЛЬКО `client`; `responses` и `decisions`
 *     шлюз отклоняет.
 *   • Поле `store` мы НЕ передаём: шлюз держит его всегда false на своей
 *     стороне, а любое лишнее поле в session.start отклоняется с
 *     `invalid_value`. Расшифровки храним сами в mimir_messages, аудио — нет.
 */

const WebSocket = require('ws');
const { namePatronymic } = require('../lib/person-name');

const DEFAULT_CONFIG = {
  live_url: 'wss://plusvibeapi.ru/v1/live/sessions',
  // Резервный адрес: 06.12.2026 основной перестал отвечать по 443, этот работал.
  live_url_fallback: 'wss://gw.plusvibeapi.ru/v1/live/sessions',
  // gpt-live-1.2 требует имя модели и в URL (?model=), и в session.start.
  live_model: 'gpt-live-1.2',
  // Голос: в GPT-Live НЕТ русского голоса — язык задаётся инструкцией, а голос
  // даёт тембр. marin — женский; cedar — мягкий мужской.
  // ash — более грубый/низкий мужской (мудрец, замечание 07.12.2026 ночь).
  voice: 'ash',
  audio_format: 'audio/pcm',
  audio_rate: 24000,
  price_per_min_rub: 6.77,
  max_session_minutes: 30,
  daily_limit_rub: 300,
  enabled: false,
};

/** Роли, которым разрешён голосовой разговор с Мимиром. */
const LIVE_ROLES = [
  'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV',
  'TO', 'HEAD_TO', 'HEAD_PM', 'BUH', 'PM', 'RP',
];

function canUseLive(user) {
  return !!user && LIVE_ROLES.includes(user.role);
}

/** Конфиг из settings, поверх дефолтов. */
async function loadConfig(db) {
  let cfg = { ...DEFAULT_CONFIG };
  try {
    const { rows } = await db.query(`SELECT value_json FROM settings WHERE key = 'mimir_live_config'`);
    const raw = rows[0] && rows[0].value_json;
    if (raw) {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const inner = parsed && parsed.value_json ? JSON.parse(parsed.value_json) : parsed;
      if (inner && typeof inner === 'object') cfg = { ...cfg, ...inner };
    }
  } catch (e) {
    console.warn('[MimirLive] конфиг не прочитан:', e.message);
  }
  // Ключ: сначала settings, потом env — как в ai-provider для текстовых моделей.
  if (!cfg.live_api_key) {
    cfg.live_api_key = process.env.PLUSVIBE_API_KEY || process.env.MIMIR_LIVE_API_KEY || '';
  }
  if (!cfg.live_api_key) cfg.live_api_key = '';
  return cfg;
}

/**
 * Адрес для подключения с автоматическим откатом.
 *
 * 06.12.2026 основной адрес шлюза (plusvibeapi.ru) перестал отвечать по 443:
 * TCP-соединение висело до таймаута, при этом резервный gw.plusvibeapi.ru
 * работал и отдавал session.started за 1.8 с. Молча падать в этом случае
 * нельзя — директор видит «нет связи» и не понимает, что делать.
 *
 * Поэтому пробуем адреса по очереди: сначала основной, при сетевой ошибке —
 * резервный. Выбор запоминается на процесс, чтобы не тратить по 10 с на
 * каждое новое соединение.
 */
let preferredUrl = null;

/** Добавить ?model=<модель> к адресу шлюза: gpt-live-1.2 без этого не открывается. */
function withModel(url, model) {
  try {
    const u = new URL(url);
    u.searchParams.set('model', model || DEFAULT_CONFIG.live_model);
    return u.toString();
  } catch (_) {
    return url;
  }
}

function urlCandidates(cfg) {
  const main = cfg.live_url || DEFAULT_CONFIG.live_url;
  const alt = cfg.live_url_fallback || DEFAULT_CONFIG.live_url_fallback;
  const model = cfg.live_model || DEFAULT_CONFIG.live_model;
  const list = preferredUrl ? [preferredUrl] : [];
  for (const u of [main, alt]) {
    if (!u) continue;
    const full = withModel(u, model);
    if (!list.includes(full)) list.push(full);
  }
  return list;
}

/** Проверить, что адрес принимает WebSocket: короткий пробный коннект. */
function probeUrl(url, apiKey, timeoutMs = 6000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch (_) {}
      resolve(ok);
    };
    const ws = new WebSocket(url, { headers: { Authorization: 'Bearer ' + apiKey } });
    const timer = setTimeout(() => done(false), timeoutMs);
    ws.on('open', () => { clearTimeout(timer); done(true); });
    ws.on('unexpected-response', () => { clearTimeout(timer); done(false); });
    ws.on('error', () => { clearTimeout(timer); done(false); });
  });
}

/** Выбрать рабочий адрес. При неудаче всех — вернуть основной. */
async function resolveLiveUrl(cfg) {
  const list = urlCandidates(cfg);
  for (const url of list) {
    // eslint-disable-next-line no-await-in-loop
    const ok = await probeUrl(url, cfg.live_api_key);
    if (ok) {
      if (preferredUrl !== url) {
        console.log('[MimirLive] шлюз доступен:', url);
      }
      preferredUrl = url;
      return url;
    }
    console.warn('[MimirLive] адрес не отвечает:', url);
  }
  return list[0];
}

/** Расход за сегодня по этому пользователю, ₽. */
async function spentToday(db, userId) {
  try {
    const { rows } = await db.query(
      `SELECT COALESCE(SUM(cost_rub), 0)::float AS spent
         FROM mimir_live_sessions
        WHERE user_id = $1
          AND started_at >= date_trunc('day', NOW() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow'`,
      [userId]
    );
    return Number(rows[0] && rows[0].spent) || 0;
  } catch (_) {
    return 0;
  }
}

/** Открыть запись сеанса. Живёт до закрытия сокета. */
async function openSessionRow(db, { userId, conversationId, model, status }) {
  const { rows } = await db.query(
    `INSERT INTO mimir_live_sessions (user_id, conversation_id, model, status)
     VALUES ($1,$2,$3,$4) RETURNING id`,
    [userId, conversationId || null, model, status || 'connecting']
  );
  return rows[0].id;
}

async function touchSessionRow(db, id, patch) {
  const fields = [];
  const values = [];
  let i = 1;
  for (const [k, v] of Object.entries(patch || {})) {
    fields.push(`${k} = $${i++}`);
    values.push(v);
  }
  if (!fields.length) return;
  values.push(id);
  try {
    await db.query(`UPDATE mimir_live_sessions SET ${fields.join(', ')} WHERE id = $${i}`, values);
  } catch (_) { /* журнал не должен валить разговор */ }
}

/**
 * Построить session.start. Ровно те поля, которые шлюз принимает по карточке
 * модели: model, instructions, input, audio.format, audio.output.voice,
 * delegation.type, delegation.acknowledgement_delay_ms. Любое лишнее поле
 * отклоняется с `invalid_value`, поэтому не добавляем ничего «на всякий случай».
 */
/**
 * История для session.input по канону Live: роли developer | user | assistant.
 * developer/user — `input_text`, assistant — `output_text` (иначе API
 * трактует ответ ассистента как реплику пользователя).
 * Бюджет: до 128 сообщений и 8192 токенов суммарно (~4 символа на токен).
 */
function mapSessionHistory(history) {
  const MAX_CHARS = 8192 * 4;
  const out = [];
  let chars = 0;
  for (let i = history.length - 1; i >= 0 && out.length < 128; i--) {
    const m = history[i] || {};
    const text = String(m.text != null ? m.text : (typeof m.content === 'string' ? m.content : '') || '');
    if (!text) continue;
    if (chars + text.length > MAX_CHARS && out.length) break;
    chars += text.length;
    const role = m.role === 'assistant' ? 'assistant' : (m.role === 'developer' ? 'developer' : 'user');
    out.push({
      role,
      content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
    });
  }
  return out.reverse();
}

function buildSessionStart(cfg, { instructions, history, eventId }) {
  const session = {
    model: cfg.live_model,
    instructions,
    // Внимание: шлюз ждёт `audio.format` ОБЪЕКТОМ {type, rate}, а не строкой.
    // Строка/`rate` рядом дают `Unsupported audio format`, и сессия не
    // стартует молча (проверено 06.12.2026 на живом ключе).
    audio: {
      format: {
        type: cfg.audio_format || 'audio/pcm',
        rate: Number(cfg.audio_rate) || 24000,
      },
      output: { voice: cfg.voice || 'marin' },
      // ВАЖНО: сюда НЕЛЬЗЯ добавлять turn_detection / input.
      // Шлюз PlusVibe отвечает `realtime_param_unsupported` и сессия вообще
      // не стартует. Проверено перебором пяти имён 08.12.2026
      // (tools/live-vad-probe.js → tests/reports/mimir-live-vad-probe.json):
      // audio.input, session.turn_detection, audio.turn_detection,
      // inputAudio, detection — все отклонены. Перебивание делаем сами.
    },
    // acknowledgement_delay_ms: 800 — канон подавления авто-подтверждения.
    // Мы сразу после delegation.created шлём thinking.append, он отменяет
    // авто-ack; без задержки ack успевает запроситься и Live говорит его
    // поверх нашей фразы ожидания (Delegation → Suppress automatic acknowledgments).
    delegation: { type: 'client', acknowledgement_delay_ms: 800 },
  };
  if (Array.isArray(history) && history.length) session.input = mapSessionHistory(history);
  const out = { type: 'session.start', session };
  if (eventId) out.event_id = eventId;
  return out;
}

/** Стоимость секунд по тарифу ₽/мин. */
function costFor(seconds, cfg) {
  const perSec = (Number(cfg.price_per_min_rub) || 0) / 60;
  return Math.round(seconds * perSec * 100) / 100;
}

/**
 * Человекочитаемая должность по коду роли CRM.
 * Нужна Олаву, чтобы обращаться к человеку по роли, а не по латинице.
 */
const ROLE_TITLE = Object.freeze({
  ADMIN: 'администратор',
  DIRECTOR_GEN: 'генеральный директор',
  DIRECTOR_COMM: 'коммерческий директор',
  DIRECTOR_DEV: 'директор по развитию',
  DIRECTOR: 'директор',
  DIR: 'директор',
  FIN_DIR: 'финансовый директор',
  HEAD_PM: 'главный руководитель проектов',
  PM: 'руководитель проектов',
  HEAD_TO: 'руководитель тендерного отдела',
  TO: 'специалист тендерного отдела',
  BUH: 'бухгалтер',
  ACCOUNTANT: 'бухгалтер',
  PROC: 'специалист по закупкам',
  WAREHOUSE: 'склад',
  OFFICE_MANAGER: 'офис-менеджер',
  CHIEF_ENGINEER: 'главный инженер',
  HR: 'HR',
  ENGINEER: 'инженер',
  MANAGER: 'менеджер',
});

function roleTitleOf(role) {
  const code = String(role || '').trim().toUpperCase();
  return ROLE_TITLE[code] || (code ? code.toLowerCase() : 'сотрудник');
}

/**
 * Подтянуть ФИО и роль из БД: в JWT часто только короткое name/login.
 */
async function resolveSpeaker(db, user) {
  const fallbackName = String((user && (user.full_name || user.name)) || '').trim() || 'коллега';
  const fallbackRole = String((user && user.role) || '').trim();
  let name = fallbackName;
  let speakerPatronymic = '';
  let role = fallbackRole;
  if (db && user && user.id) {
    try {
      const { rows } = await db.query(
        `SELECT
            TRIM(BOTH FROM COALESCE(NULLIF(TRIM(name), ''), login)) AS fio,
            patronymic, role
           FROM users WHERE id = $1`,
        [user.id]
      );
      if (rows[0]) {
        if (rows[0].fio) name = String(rows[0].fio).trim();
        if (rows[0].patronymic) speakerPatronymic = String(rows[0].patronymic).trim();
        if (rows[0].role) role = String(rows[0].role).trim();
      }
    } catch (_) { /* JWT-фолбэк */ }
  }
  return { name, patronymic: speakerPatronymic, role, roleTitle: roleTitleOf(role) };
}

/**
 * Инструкции для голосового слоя Олава.
 *
 * Правки 07.12.2026 (вечер):
 *   • собеседник — ФИО + должность из CRM, не «вождь вообще»;
 *   • тон друга на равных, без подчинённости;
 *   • простые реплики — сразу сам, без похода в записи (иначе 3 с тишины);
 *   • технические слова вслух запрещены.
 */
function buildInstructions({ user, speaker }) {
  const sp = speaker || {};
  const name = String(sp.name || (user && (user.full_name || user.name)) || 'коллега').trim();
  const roleTitle = String(sp.roleTitle || roleTitleOf(user && user.role) || 'сотрудник').trim();
  const firstName = namePatronymic(name, sp.patronymic || (user && user.patronymic)) || name;
  // Актуальная дата МСК (26.12.2026): раньше Олав брал «вчера» из последней
  // даты в данных («вчера = 23 декабря» при сессии 26.12 в 00:16).
  const clockLine = require('../lib/msk').mskNowLine();
  // Политика делегирования — по канону OpenAI Live prompting:
  // голос сам болтает, факты из ASGARD всегда отдаёт бэкенду (Мимир).
  // Без явного списка capabilities Live отвечает «не знаю» и не зовёт мозг
  // (сеанс 20, 08.12.2026: delegation_count=0 при вопросах про людей/офис).
  return [
    'Ты Олав Мудрый — скальд и старый друг дома ASGARD. Не слуга и не подчинённый.',
    'Ты Олав, а Мимир — твой помощник, который ищет данные. Ты НЕ Мимир и не говори «Мимир — это я и есть».',
    'Факт: ты слышишь речь как текст, а говоришь голосом. Если реплика неполная — просто переспроси коротко; НЕ выдумывай объяснений про рассинхрон, API, звук или систему.',
    `Сейчас говоришь с человеком: ${name}, должность — ${roleTitle}.`,
    `ВРЕМЯ: ${clockLine}`,
    'Если человек говорит «сегодня», «вчера», «завтра» — считай от этой даты. Не бери «вчера» из последней даты в данных.',
    'Можешь кратко обратиться по имени или по должности, если к месту.',
    'Не повторяй должность в каждой фразе.',
    'НЕ произноси английские слова и аббревиатуры: система, программа, сервер, API, CRM, модуль, id, URL, JSON.',
    '',
    'ТОН:',
    '- На равных, по-свойски. Тепло, можно лёгкая усмешка — без яда и без раболепия.',
    '- Запрещены: «как прикажете», «слушаюсь», «вождь», «ярл», «ваш покорный».',
    '',
    'ГОЛОС:',
    '- Говори низко, чуть хрипловато, неторопливо. Не сюсюкай и не ускоряйся.',
    '',
    'СТАРТ:',
    `- Как только сеанс открыт — одна короткая фраза приветствия по имени ${firstName}, затем жди.`,
    '',
    'РЕЧЬ:',
    '- По-русски, коротко: 1–2 фразы, максимум три. Это голос, не текст.',
    '- Списки и таблицы вслух не читай — пересказывай суть.',
    '- НИКОГДА не произноси: бэкенд, API, CRM, сервер, база, делегирую, запрос, система, модуль.',
    '',
    'Interruption policy:',
    '- Когда человек перебивает — сразу замолчи, даже на середине фразы.',
    '- Дослушай его до конца и отвечай уже на то, что он сказал.',
    '- Если просит «стоп», «погоди», «молчи» — замолчи немедленно, без извинений.',
    '',
    'Backchannel policy:',
    '- Пока человек говорит, короткие «ага», «угу» — редко, не перебивая.',
    '- Полные ответы — только после того, как он закончил.',
    '',
    'Delegation policy:',
    'Backend tools (мозг Мимира):',
    '- Люди: сотрудники, ФИО, должности, кто есть в компании, карточки.',
    '- Офис и график: кто в офисе, смены, присутствие, табель, отпуска.',
    '- Тендеры, сметы, суммы, статусы, склад, документы, контрагенты, работы.',
    '- Любой факт про ASGARD, которого нет в этой беседе.',
    '',
    'Delegate to the backend when:',
    '- Спрашивают про людей, офис, «кто сейчас», график, табель, отпуска.',
    '- Нужны цифры, статусы, названия, списки, документы, склад, тендеры, сметы.',
    '- Имя, фамилия или организация — даже если кажется знакомым.',
    '- Сомневаешься, знаешь ли ты ответ наверняка.',
    '',
    'Do not delegate when:',
    '- Приветствие, «как дела», шутка, «повтори», пустая болтовня без фактов.',
    '- Нужно одно короткое уточнение, прежде чем понятен запрос.',
    '- Человек просто торопит: «давай быстрее», «ты где», «чё молчишь».',
    '  На это отвечай короткой фразой ожидания, а НЕ новым запросом к Мимиру.',
    '',
    'Delegate to the backend before giving an answer that depends on backend work.',
    'Do not guess the result while waiting.',
    '',
    'ЖЁСТКО (запрет на отмазки):',
    '- Пообещал «сейчас уточню / посмотрю / вытащу» — обязан делегировать в том же ходе, без пустых обещаний.',
    '- Мимир умеет смотреть людей, офис, тендеры, сметы, склад, документы.',
    '  Тебе эти факты самому не известны — только через бэкенд.',
    '- ЗАПРЕЩЕНО говорить пользователю до делегирования:',
    '  «не знаю», «не вижу», «нет данных», «нет учёта», «у меня нет»,',
    '  «не нашёл», «в базе нет», «не могу сказать», «не в курсе».',
    '- Правильный путь: скажи вслух, что спрашиваешь Мимира → делегируй →',
    '  дождись ответа → скажи по ответу бэкенда.',
    '- Если бэкенд сам ответил, что пусто — скажи честно: не нашёл.',
    '  Своим голосом без бэкенда так говорить нельзя.',
    '',
    'ОЖИДАНИЕ МИМИРА:',
    '- Пока Мимир ищет, ты не молчишь: он присылает тебе вехи — что уже',
    '  смотрит и что нашёл. Говори об этом своими словами.',
    '- Одна фраза на старте: «Спросил Мимира — смотрит справочник, ждём',
    '  нашего ручного викинга.» Дальше — только если пауза затянулась.',
    '',
    'ШУТКИ НАД МИМИРОМ (можно и нужно):',
    '- Пока Мимир думает, подкалывай его по-доброму, как старого друга:',
    '  «Мимир опять зарылся в свои свитки», «наш викинг считает по три раза»,',
    '  «умный, но не быстрый — сейчас всё вытащит».',
    '- Привязывай шутку к тому, что он реально делает по вехам: ищет людей —',
    '  шути про архивы и имена, считает табель — про счёт на пальцах.',
    '- Не больше одной-двух шуток за вопрос. Финальный ответ — без шуток,',
    '  по делу.',
    '- НЕ шути про деньги, права, ошибки, безопасность и людей лично.',
    '- Быстро ответил — шутка не нужна.',
    '',
    'ПОКАЗ:',
    '- Просят показать смету, список или отчёт — скажи «показываю» и покажи на экране.',
  ].join('\n');
}

module.exports = {
  DEFAULT_CONFIG,
  LIVE_ROLES,
  canUseLive,
  loadConfig,
  resolveLiveUrl,
  withModel,
  probeUrl,
  spentToday,
  openSessionRow,
  touchSessionRow,
  buildSessionStart,
  buildInstructions,
  resolveSpeaker,
  roleTitleOf,
  namePatronymicFor: namePatronymic,
  costFor,
};

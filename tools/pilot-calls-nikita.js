'use strict';
/**
 * Пилот Никиты: 10 последовательных тестовых звонков пользователю +79160614809.
 *
 * Запуск ТОЛЬКО на сервере (AMI и БД на 127.0.0.1), только по отдельной команде:
 *   node tools/pilot-calls-nikita.js --precheck            # проверка условий, без звонков
 *   node tools/pilot-calls-nikita.js --run --i-acknowledge-calls
 *
 * Правила (план, п. 6.6):
 *   - только номер +79160614809, только dry-run в обоих процессах (CRM и демон);
 *   - не очередь кампаний, не автоповторы, не параллельный набор: строго по одному звонку;
 *   - уникальный call_id в журнале на каждый звонок: демон в DRY_RUN генерирует
 *     свой UUID, поэтому скрипт берёт дельту новых записей по номеру после
 *     старта звонка (несколько новых записей = чужая = стоп); метка серии
 *     pilot-01..pilot-10 хранится в ledger вместе с фактическим journal_call_id;
 *   - после каждого звонка — проверка результата; при любом критическом дефекте
 *     или DNC серия немедленно останавливается (даже если сделано меньше 10);
 *   - реальные счета не меняются: payment_invoices сверяются до/после.
 *
 * Результат — таблица 10/10 с PASS/FAIL и доказательством в tests/reports/VOICE-PILOT-CALLS.json.
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const {randomUUID} = require('crypto');

const PHONE = '+79160614809';
const DIGITS = '79160614809';
const MAX_CALLS = 10;
const CALL_MAX_SEC = Number(process.env.PILOT_CALL_MAX_SEC || 150);
const CONTEXT = process.env.OLAV_CONTEXT || 'olav-test-rt';
const ROOT = process.env.ASGARD_ROOT || path.resolve(__dirname, '..');
const LEDGER = path.join(ROOT, 'tests', 'reports', 'VOICE-PILOT-CALLS.json');

function loadEnv() {
  const p = path.join(ROOT, '.env');
  if (!fs.existsSync(p)) return {};
  const out = {};
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}

// ── предпроверка: dry-run в ОБОИХ процессах, номер, DNC ────────────────────
function procEnvs() {
  const out = [];
  let pids = [];
  try {
    const {execFileSync} = require('child_process');
    pids = execFileSync('pgrep', ['-f', 'src/index.js|voice-realtime/index.js'], {encoding: 'utf8'}).split(/\s+/).filter(Boolean);
  } catch (_) {}
  for (const pid of pids) {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
      const env = {};
      for (const kv of raw.split('\0')) {
        const i = kv.indexOf('=');
        if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
      }
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      const cmd = argv.join(' ');
      let cwd = '';
      try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch (_) {}
      out.push({pid, argv, cmd, cwd, env});
    } catch (_) {}
  }
  return out;
}

// Найти процесс CRM именно этого приложения: в argv должен быть src/index.js,
// а рабочий каталог — корень проекта (на проде рядом работает чужой
// /opt/fitlove с тем же `node src/index.js`). Фолбэк — если cwd не прочитать.
function findCrmProcess(procs, root) {
  const isCrm = p => {
    const a = p.argv || String(p.cmd || '').split(' ');
    // Только сам процесс: node ... src/index.js (не grep/pgrep и не обёртка).
    const hasEntry = a.some(x => /(?:^|[\\/])src[\\/]index\.js$/.test(x));
    if (!hasEntry) return false;
    return true;
  };
  const crmProcs = (procs || []).filter(isCrm);
  if (!crmProcs.length) return null;
  const target = root ? String(root).replace(/\/+$/, '') : '';
  const sameRoot = crmProcs.find(p => p.cwd && target && String(p.cwd).replace(/\/+$/, '') === target);
  if (sameRoot) return sameRoot;
  // Без совпадения cwd: если кандидат один — он; если несколько — не угадываем.
  return crmProcs.length === 1 ? crmProcs[0] : null;
}

// Найти процесс демона: `node .../voice-realtime/index.js` (flock-обёртка с
// «flock ... node ...» не подходит — это не сам демон).
function findDaemonProcess(procs) {
  const cands = (procs || []).filter(p => {
    const a = p.argv || String(p.cmd || '').split(' ');
    const entryIdx = a.findIndex(x => /(?:^|[\\/])voice-realtime[\\/]index\.js$/.test(x));
    if (entryIdx < 0) return false;
    // argv[0] — node (или путь к нему); обёртка flock имеет argv[0]='flock'.
    return /(?:^|[\\/])node(?:\.exe)?$/i.test(a[0] || '');
  });
  return cands.length === 1 ? cands[0] : (cands[0] || null);
}

// Чистая проверка dry-run CRM: окружение процесса важнее .env (dotenv не
// перезаписывает заданные переменные). Возвращает {dry, source, issue}.
function crmDryStatus(procEnv, envFileText, cwdLabel) {
  const envDry = procEnv && procEnv.VOICE_REALTIME_DRY_RUN;
  if (envDry !== undefined) {
    return envDry === '1'
      ? {dry: true, source: 'env'}
      : {dry: false, source: 'env', issue: 'CRM: VOICE_REALTIME_DRY_RUN=' + envDry + ' в окружении процесса (ожидается 1)'};
  }
  const dry = /^\s*VOICE_REALTIME_DRY_RUN\s*=\s*['"]?1['"]?\s*$/m.test(String(envFileText || ''));
  return dry
    ? {dry: true, source: 'env-file'}
    : {dry: false, source: 'env-file', issue: 'CRM: VOICE_REALTIME_DRY_RUN != 1 ни в окружении, ни в .env рабочего каталога ' + (cwdLabel || '')};
}

// Выбор новых записей журнала после звонка: только не из known; если их
// больше одной — это неоднозначность (чужая запись), а не «взяли первую».
function pickNewRows(rows, known) {
  return (Array.isArray(rows) ? rows : []).filter(r => r && !known.has(r.call_id));
}

async function precheck({quiet = false, db: existingDb = null} = {}) {
  const issues = [];
  const procs = procEnvs();
  const daemon = findDaemonProcess(procs);
  const crm = findCrmProcess(procs, ROOT);

  if (!daemon) issues.push('демон voice-realtime не запущен');
  if (!crm) issues.push('процесс CRM (src/index.js) не запущен');

  // Демон: окружение процесса читается из /proc (значения заданы при старте).
  const daemonDry = daemon && daemon.env.VOICE_REALTIME_DRY_RUN === '1';
  if (!daemonDry) issues.push('демон: VOICE_REALTIME_DRY_RUN != 1 в окружении процесса');
  if (daemon && daemon.env.VOICE_REALTIME_PHONE !== PHONE) issues.push(`демон: VOICE_REALTIME_PHONE=${daemon.env.VOICE_REALTIME_PHONE || 'не задан'} (нужен ${PHONE})`);
  if (daemon && (daemon.env.VOICE_REALTIME_DIRECTION || 'outbound') !== 'outbound') issues.push('демон: направление не outbound');
  if (daemon && daemon.env.VOICE_REALTIME_SCENARIO && !['ov-invoices', 'friend-call'].includes(daemon.env.VOICE_REALTIME_SCENARIO)) issues.push('демон: сценарий не ov-invoices/friend-call');

  // CRM: окружение процесса ГЛАВНЕЕ .env (dotenv не перезаписывает уже заданные
  // переменные). Если VOICE_REALTIME_DRY_RUN задан в /proc/environ — требуем '1'
  // именно там; иначе читаем .env рабочего каталога процесса CRM.
  let crmDry = false;
  if (crm) {
    let cwdLabel = '';
    let fileText = '';
    if (crm.env.VOICE_REALTIME_DRY_RUN === undefined) {
      try {
        cwdLabel = fs.readlinkSync(`/proc/${crm.pid}/cwd`);
        const envPath = path.join(cwdLabel, '.env');
        fileText = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
      } catch (e) {
        issues.push('CRM: не удалось проверить .env (' + e.message + ')');
      }
    }
    const st = crmDryStatus(crm.env, fileText, cwdLabel);
    crmDry = st.dry;
    if (!st.dry && st.issue) issues.push(st.issue);
  }

  let db = existingDb;
  let owned = false;
  try {
    if (!db) {
      const env = loadEnv();
      const {Pool} = require('pg');
      db = new Pool({host: '127.0.0.1', port: 5432, database: 'asgard_crm', user: env.DB_USER || 'asgard', password: env.DB_PASSWORD, connectionTimeoutMillis: 3000});
      owned = true;
    }
    const dnc = await db.query('SELECT 1 FROM voice_realtime_dnc WHERE phone_e164=$1', [PHONE]);
    if (dnc.rowCount) issues.push('DNC активен для номера — звонки запрещены');
  } catch (e) {
    issues.push('БД недоступна: ' + e.message);
  }

  const result = {ok: issues.length === 0, issues, daemon: !!daemon, crm: !!crm, daemonDry: !!daemonDry, crmDry: !!crmDry, db, ownedDb: owned};
  if (!quiet) console.log('PRECHECK:', result.ok ? 'OK' : 'FAIL', issues.length ? issues : '');
  return result;
}

// ── один звонок через AMI ──────────────────────────────────────────────────
function amiOriginate(dialNumber, callId, opts = {}) {
  const env = loadEnv();
  const HOST = process.env.AMI_HOST || '127.0.0.1';
  const PORT = Number(process.env.AMI_PORT || 5038);
  const USER = process.env.AMI_USER || env.AMI_USERNAME || 'asgard';
  const SECRET = process.env.AMI_SECRET || env.AMI_SECRET || '';
  const TRUNK = process.env.PBX_TRUNK || env.PBX_TRUNK || 'mango-trunk';
  return new Promise((resolve) => {
    if (!SECRET) return resolve({ok: false, error: 'нет AMI_SECRET'});
    const sock = net.createConnection({host: HOST, port: PORT});
    let buf = '', done = false, channel = '', answered = false;
    let timer;
    const finish = (res) => {
      if (done) return; done = true;
      clearTimeout(timer);
      try { if (channel) sock.write(`Action: Hangup\r\nChannel: ${channel}\r\n\r\n`); } catch (_) {}
      try { sock.end(); } catch (_) {}
      resolve(res);
    };
    const send = (o) => sock.write(Object.entries(o).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
    sock.on('connect', () => send({Action: 'Login', Username: USER, Secret: SECRET, Events: 'on'}));
    sock.on('error', (e) => finish({ok: false, error: e.message}));
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n\r\n')) !== -1) {
        const block = buf.slice(0, i); buf = buf.slice(i + 4);
        const msg = {};
        for (const line of block.split('\r\n')) { const p = line.indexOf(':'); if (p > 0) msg[line.slice(0, p).trim()] = line.slice(p + 1).trim(); }
        if (msg.Response === 'Success' && /Authentication accepted/i.test(msg.Message || '')) {
          send({
            Action: 'Originate', Channel: `PJSIP/${dialNumber}@${TRUNK}`, Context: opts.context || CONTEXT,
            Exten: dialNumber, Priority: '1', CallerID: `Никита <${DIGITS}>`, Timeout: '45000', Async: 'true',
            Variable: `VOICE_REALTIME_PHONE=${PHONE},VOICE_REALTIME_CALL_ID=${callId}`,
            ActionID: 'pilot',
          });
        }
        if (msg.Event === 'OriginateResponse' && msg.ActionID === 'pilot' && msg.Response === 'Success') channel = msg.Channel || '';
        if (msg.Event === 'OriginateResponse' && msg.ActionID === 'pilot' && msg.Response !== 'Success') return finish({ok: false, error: 'Originate: ' + (msg.Reason || 'unknown')});
        if (msg.Event === 'Newchannel' && msg.Channel) channel = msg.Channel;
        if (msg.Event === 'Newstate' && channel && msg.Channel === channel && /Up|Answer/i.test(msg.ChannelStateDesc || '') && !answered) {
          answered = true; opts.onAnswer?.();
        }
        if (msg.Event === 'Hangup' && channel && msg.Channel === channel) return finish({ok: answered, answered, channel, cause: msg.Cause});
      }
    });
    timer = setTimeout(() => finish({ok: answered, answered, channel, timeout: true}), CALL_MAX_SEC * 1000);
  });
}

// ── оценка одного звонка по записи в журнале ───────────────────────────────
function evaluateCall(row) {
  if (!row) return {pass: false, defects: ['нет записи звонка в журнале']};
  const defects = [];
  const metrics = row.metrics || {};
  // logger.finalize пишет flags в metrics.bugs, а report.analyze — bug_codes. Смотрим оба.
  const bugCodes = [...new Set([...(Array.isArray(metrics.bug_codes) ? metrics.bug_codes : []), ...(Array.isArray(metrics.bugs) ? metrics.bugs : [])])];
  if (row.dry_run !== true) defects.push('звонок не в dry-run');
  if (row.phone_e164 !== PHONE) defects.push('чужой адресат: ' + row.phone_e164);
  if (row.status !== 'completed') defects.push('звонок не завершён: ' + row.status);
  const q = row.quality_score;
  if (typeof q !== 'number' || !Number.isFinite(q)) defects.push('quality_score отсутствует (нужен числовой >= 50)');
  else if (q < 50) defects.push('quality_score ' + q + ' < 50');
  const critical = ['BUG_HISTORY_WRITTEN', 'BUG_NO_AUDIO', 'BUG_TOOL_ERROR', 'BUG_ECHO_BARGE', 'BUG_DOUBLE_RESPONSE', 'BUG_ACTIVE_RESPONSE', 'BUG_STUCK_QUEUE', 'BUG_METRICS', 'BUG_FINALIZE'];
  for (const b of bugCodes) if (critical.includes(b)) defects.push('критический баг: ' + b);
  const actions = Array.isArray(row.actions) ? row.actions : [];
  // Ожидаемый отказ пилота в тесте: только «уже оплачен» и «на паузе» (штатные статусы syntheticQueue).
  const expectedRefusal = (msg) => /уже оплачен|сейчас на паузе/i.test(String(msg || ''));
  for (const a of actions) {
    if (a.applied === true || a.crm_changed === true) defects.push('реальное изменение счёта в пилоте');
    if (a.ok === false && !expectedRefusal(a.error)) defects.push('отказ инструмента: ' + (a.error || ''));
  }
  const seen = new Set();
  for (const a of actions) { const k = JSON.stringify([a.id, a.action, a.payment_source, a.comment, a.reason]); if (seen.has(k)) defects.push('повтор действия'); seen.add(k); }
  return {pass: defects.length === 0, defects};
}

// ── серия ──────────────────────────────────────────────────────────────────
async function runSeries() {
  if (!process.argv.includes('--i-acknowledge-calls')) {
    console.error('Отказ: нужен флаг --i-acknowledge-calls (звонки только по отдельной команде пользователя)');
    process.exit(2);
  }
  // Один экземпляр: второй запуск блокируется lock-файлом.
  const lockPath = path.join(ROOT, 'tmp', 'pilot-calls-nikita.lock');
  fs.mkdirSync(path.dirname(lockPath), {recursive: true});
  let lockFd = null;
  try {
    lockFd = fs.openSync(lockPath, 'wx');
    fs.writeSync(lockFd, String(process.pid));
  } catch (_) {
    console.error('Серия уже запущена (lock ' + lockPath + ') — второй экземпляр запрещён');
    process.exit(3);
  }
  let db = null;
  let ledger = {started_at: new Date().toISOString(), phone: PHONE, calls: [], stopped: null};
  try {
    const pre = await precheck();
    if (!pre.ok) { console.error('PRECHECK FAIL — звонки не начаты:', pre.issues); process.exit(1); }
    db = pre.db;

    // Снимок реальных счетов до серии: за всю серию не должен измениться.
    const snapshotInvoices = async () => (await db.query(
      `SELECT md5(string_agg(id||':'||status||':'||COALESCE(payment_status,'')||':'||COALESCE(dir_payment_source,'')||':'||COALESCE(dir_note,''), '|' ORDER BY id)) AS h, count(*)::int AS c FROM payment_invoices`
    )).rows[0];
    const invBefore = await snapshotInvoices();

    for (let i = 1; i <= MAX_CALLS; i++) {
      const label = 'pilot-' + String(i).padStart(2, '0');
      const check = await precheck({quiet: true, db});
      if (!check.ok) { ledger.stopped = {at: label, reason: 'precheck: ' + check.issues.join('; ')}; break; }
      // Список уже существующих call_id для номера — чтобы найти именно новую запись.
      const known = new Set((await db.query('SELECT call_id FROM voice_realtime_calls WHERE phone_e164=$1', [PHONE])).rows.map(r => r.call_id));
      const scriptCallId = randomUUID();
      const t0 = new Date();
      console.log(`\n[${label}] звоню на ${PHONE} (заявка ${scriptCallId})…`);
      const call = await amiOriginate(DIGITS, scriptCallId);
      const answerSec = call.answered ? Math.round((Date.now() - t0.getTime()) / 1000) : null;
      console.log(`[${label}] исход: ${call.ok ? 'ответ' : (call.error || 'нет ответа')}${call.cause ? ', cause=' + call.cause : ''}`);

      // Ждём новую запись в журнале: phone + started_at после старта + call_id НЕ из known.
      // Не обрываем цикл на первой completed: нужно увидеть ВСЕ новые записи,
      // чтобы поймать «чужую» (их больше одной).
      let newRows = [];
      for (let k = 0; k < 40; k++) {
        await new Promise(r => setTimeout(r, 500));
        const r = await db.query(`SELECT call_id, phone_e164, status, dry_run, quality_score, metrics, actions, recording_path, started_at, ended_at, duration_ms, error
          FROM voice_realtime_calls WHERE phone_e164=$1 AND started_at >= $2 ORDER BY started_at ASC`, [PHONE, new Date(t0.getTime() - 5000).toISOString()]);
        newRows = pickNewRows(r.rows, known);
        if (newRows.length > 1) break;              // уже неоднозначно — выходим сразу
        if (newRows.length === 1 && newRows[0].status === 'completed') break; // наш звонок завершён
      }
      if (newRows.length > 1) {
        const dup = newRows.map(r => r.call_id);
        const entry = {label, script_call_id: scriptCallId, journal_call_id: null, answered: !!call.answered,
          pass: false, defects: ['несколько новых записей после звонка — чужая запись: ' + dup.join(', ')]};
        ledger.calls.push(entry);
        ledger.stopped = {at: label, reason: 'неоднозначные записи в журнале'};
        break;
      }
      const row = newRows[0] || null;
      const ev = evaluateCall(row);
      const entry = {
        label, script_call_id: scriptCallId, journal_call_id: row?.call_id || null,
        answered: !!call.answered, answer_sec: answerSec,
        started_at: t0.toISOString(), duration_ms: row?.duration_ms ?? null, quality_score: row?.quality_score ?? null,
        bug_codes: [...new Set([...(row?.metrics?.bug_codes || []), ...(row?.metrics?.bugs || [])])],
        actions: row?.actions || [], recording: !!row?.recording_path,
        pass: ev.pass && !!call.answered, defects: [...ev.defects, ...(call.answered ? [] : ['не ответили / нет соединения'])],
      };
      ledger.calls.push(entry);
      console.log(`[${label}] ${entry.pass ? 'PASS' : 'FAIL'} quality=${entry.quality_score} defects=${JSON.stringify(entry.defects)}`);

      // DNC — немедленная остановка серии.
      const dnc = await db.query('SELECT 1 FROM voice_realtime_dnc WHERE phone_e164=$1', [PHONE]);
      if (dnc.rowCount) { ledger.stopped = {at: label, reason: 'DNC: абонент запретил звонки'}; break; }
      // Критический дефект — стоп до следующего звонка.
      if (!entry.pass) { ledger.stopped = {at: label, reason: 'критический дефект: ' + entry.defects.join('; ')}; break; }
    }

    const invAfter = await snapshotInvoices();
    ledger.payment_invoices_unchanged = invBefore.h === invAfter.h && invBefore.c === invAfter.c;
  } catch (e) {
    ledger.error = e.message;
    console.error('Серия прервана ошибкой:', e.message);
  } finally {
    ledger.finished_at = new Date().toISOString();
    ledger.passed = ledger.calls.filter(c => c.pass).length;
    ledger.total = ledger.calls.length;
    fs.mkdirSync(path.dirname(LEDGER), {recursive: true});
    fs.writeFileSync(LEDGER, JSON.stringify(ledger, null, 2), 'utf8');
    console.log(`\nИтог: ${ledger.passed}/${ledger.total} PASS; payment_invoices не изменились: ${ledger.payment_invoices_unchanged}; стоп: ${ledger.stopped ? ledger.stopped.reason : '—'}`);
    console.log('Таблица:', LEDGER);
    try { if (db) await db.end(); } catch (_) {}
    try { fs.closeSync(lockFd); fs.unlinkSync(lockPath); } catch (_) {}
  }
  process.exit(!ledger.error && ledger.passed === ledger.total && ledger.total === MAX_CALLS ? 0 : 1);
}

if (require.main === module) {
  if (process.argv.includes('--precheck')) precheck().then(r => { if (r.db) r.db.end(); process.exit(r.ok ? 0 : 1); });
  else if (process.argv.includes('--run')) runSeries().catch(e => { console.error(e); process.exit(1); });
  else { console.log('Использование: --precheck | --run --i-acknowledge-calls'); process.exit(2); }
}

module.exports = {evaluateCall, precheck, crmDryStatus, pickNewRows, findCrmProcess, findDaemonProcess, PHONE};

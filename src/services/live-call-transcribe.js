'use strict';
/**
 * Живой срез записи разговора — транскрипт ДО отбоя.
 *
 * ЗАЧЕМ. Клиент звонит, оператор отвечает. Ждать конца разговора, чтобы ИИ
 * понял услугу, — значит открыть лист, когда клиент уже попрощался. Нужно
 * понять услугу на 40-й секунде, пока разговор идёт.
 *
 * ПОЧЕМУ ЭТО РАБОТАЕТ. MixMonitor дописывает WAV, не обновляя размер в
 * заголовке RIFF. Проверено на проде: ffprobe читает обрезанный файл и видит
 * реальную длительность (32.64 с полный -> 19.58 с обрезанный). Поэтому:
 * копируем растущий файл, прогоняем ffmpeg для пересчёта заголовка,
 * отдаём в STT.
 *
 * ПРЕДОХРАНИТЕЛИ (стоимость STT — деньги):
 *   - первый срез на 40-й секунде;
 *   - повтор только пока услуга не определена;
 *   - максимум 6 срезов на звонок;
 *   - звонки короче 25 с не трогаем — там нечего определять.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

/** Настройки по умолчанию. Можно переопределить через env. */
const CFG = {
  firstSliceAtSec: Number(process.env.QM_LIVE_FIRST_SEC || 40),
  repeatEverySec: Number(process.env.QM_LIVE_REPEAT_SEC || 30),
  maxSlices: Number(process.env.QM_LIVE_MAX_SLICES || 6),
  minCallSec: Number(process.env.QM_LIVE_MIN_CALL_SEC || 25),
  sliceTimeoutMs: Number(process.env.QM_LIVE_TIMEOUT_MS || 20000),
};

/** Состояние по звонкам: чтобы не гонять STT на одном и том же отрезке. */
const state = new Map();

function getState(callId) {
  if (!state.has(callId)) {
    state.set(callId, {
      slices: 0,
      lastOffset: 0,      // до какой секунды уже расшифровали
      lastText: '',
      templateCode: null,
      stopped: false,
      startedAt: Date.now(),
    });
  }
  return state.get(callId);
}

/** Убрать состояние после отбоя, чтобы не текла память. */
function clearState(callId) {
  state.delete(callId);
}

/**
 * Сделать копию растущего WAV и пересчитать заголовок.
 * Возвращает путь к читаемому файлу или null.
 */
function sliceGrowingWav(recordPath) {
  if (!recordPath || !fs.existsSync(recordPath)) return null;

  const tmpIn = path.join(os.tmpdir(), `qm_slice_${Date.now()}_in.wav`);
  const tmpOut = path.join(os.tmpdir(), `qm_slice_${Date.now()}_out.wav`);

  try {
    // Копия нужна: ffmpeg не должен читать файл, который прямо сейчас пишется
    // (частичное чтение даёт битый поток). Копия — снимок на момент вызова.
    fs.copyFileSync(recordPath, tmpIn);

    // Пересчёт заголовка: без этого ffprobe/STT могут видеть 0 секунд.
    // Синхронно через execFileSync нельзя: заблокируем event loop на всех
    // звонках сразу. Поэтому промис.
    return new Promise((resolve) => {
      execFile(
        'ffmpeg',
        ['-v', 'error', '-y', '-i', tmpIn, '-ar', '8000', '-ac', '1', tmpOut],
        { timeout: CFG.sliceTimeoutMs },
        (err) => {
          try { fs.unlinkSync(tmpIn); } catch (_) {}
          if (err || !fs.existsSync(tmpOut)) {
            try { fs.unlinkSync(tmpOut); } catch (_) {}
            return resolve(null);
          }
          resolve(tmpOut);
        }
      );
    });
  } catch (_) {
    try { fs.unlinkSync(tmpIn); } catch (_) {}
    return Promise.resolve(null);
  }
}

/** Длительность файла через ffprobe. */
function probeDuration(file) {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      { timeout: 10000 },
      (err, stdout) => {
        if (err) return resolve(null);
        const v = parseFloat(String(stdout).trim());
        resolve(Number.isFinite(v) ? v : null);
      }
    );
  });
}

function cleanup(file) {
  if (!file) return;
  try { fs.unlinkSync(file); } catch (_) {}
}

/**
 * Решение: пора ли делать срез.
 *
 * @param {object} opts
 * @param {number} opts.callId
 * @param {number} opts.elapsedSec — сколько идёт разговор
 * @param {boolean} opts.alreadyDetected — услуга уже определена
 */
function shouldSlice(opts) {
  const st = getState(opts.callId);
  if (st.stopped) return { ok: false, reason: 'остановлено' };
  if (opts.alreadyDetected) return { ok: false, reason: 'услуга определена' };
  if (opts.elapsedSec < CFG.minCallSec) return { ok: false, reason: 'звонок короче 25 с' };
  if (st.slices >= CFG.maxSlices) return { ok: false, reason: 'лимит срезов исчерпан' };

  const due = st.slices === 0
    ? CFG.firstSliceAtSec
    : st.lastOffset + CFG.repeatEverySec;
  if (opts.elapsedSec < due) return { ok: false, reason: `рано: ждём ${Math.round(due)} с` };

  return { ok: true, due, sliceIndex: st.slices };
}

/**
 * Полный цикл среза: нарезать -> STT -> вернуть текст.
 *
 * @param {object} opts
 * @param {number} opts.callId
 * @param {string} opts.recordPath
 * @param {object} opts.speechkit — сервис STT
 */
async function transcribeSlice(opts) {
  const st = getState(opts.callId);
  const clean = await sliceGrowingWav(opts.recordPath);
  if (!clean) return { ok: false, reason: 'не удалось прочитать файл записи' };

  const dur = await probeDuration(clean);
  if (!dur || dur < 5) {
    cleanup(clean);
    return { ok: false, reason: `файл слишком короткий (${dur || 0} с)` };
  }

  try {
    const result = await opts.speechkit.transcribeFile(clean, { language: 'ru-RU' });
    const text = (result && (result.text || (result.segments || []).map((s) => s.text).join(' '))) || '';
    st.slices += 1;
    st.lastOffset = Math.floor(dur);
    if (text && text.length > (st.lastText || '').length) st.lastText = text;
    return { ok: true, text: st.lastText, duration: dur, sliceIndex: st.slices };
  } catch (e) {
    st.slices += 1;   // неудачная попытка тоже считается: не жжём деньги в цикле
    st.lastOffset = Math.floor(dur);
    return { ok: false, reason: 'STT: ' + e.message };
  } finally {
    cleanup(clean);
  }
}

function markDetected(callId, code) {
  const st = getState(callId);
  st.templateCode = code || null;
  st.stopped = true;   // больше не режем: услуга известна
}

function stop(callId) {
  const st = getState(callId);
  st.stopped = true;
}

module.exports = {
  CFG,
  getState,
  clearState,
  markDetected,
  stop,
  sliceGrowingWav,
  probeDuration,
  shouldSlice,
  transcribeSlice,
};

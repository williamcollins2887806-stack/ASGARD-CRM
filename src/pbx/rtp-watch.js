'use strict';

/**
 * RTP-телеметрия активных PBX-звонков.
 *
 * ЗАЧЕМ (25.11.2026). Входящий 09:10 от 74951060688: ответили, 4 секунды
 * тишины, клиент положил трубку. В записи дорожка клиента = цифровая тишина
 * (-72 dB), дорожка оператора живая. Маршрутизация сработала верно — потерялся
 * ЗВУК от клиента, то есть односторонний RTP.
 *
 * Постфактум это видно только по записи. Здесь — прижизненный детектор:
 * каждые N секунд снимаем `pjsip show channelstats` и смотрим, растут ли
 * счётчики rx/tx. Если tx растёт, а rx стоит — у нас односторонний звук,
 * пишем предупреждение и метку в плечо звонка.
 *
 * Ничего не блокирует: ошибки AMI гасим, звонок не трогаем.
 */

const SAMPLE_MS = 10000;
// Сколько секунд разговора даём, прежде чем судить: RTP может стартовать позже.
const WARMUP_MS = 4000;
// Минимум пакетов, чтобы вывод был осмысленным.
const MIN_PACKETS = 20;

/** @type {Map<string, {at:number, rx:number, tx:number, warmupDone:boolean, warned:boolean}>} */
const seen = new Map();

/**
 * Разбор вывода `pjsip show channelstats`.
 * @param {string[]} lines
 * @returns {Map<string, {rx:number, tx:number}>} по имени канала
 */
function parseChannelStats(lines) {
  const out = new Map();
  let current = null;
  for (const raw of lines || []) {
    const line = String(raw || '');
    const ch = /Channel:\s*(\S+)/.exec(line);
    if (ch) {
      current = ch[1];
      if (!out.has(current)) out.set(current, { rx: 0, tx: 0 });
      continue;
    }
    if (!current) continue;
    const rx = /\bRx:\s*(\d+)/i.exec(line);
    if (rx) { out.get(current).rx = parseInt(rx[1], 10); continue; }
    const tx = /\bTx:\s*(\d+)/i.exec(line);
    if (tx) { out.get(current).tx = parseInt(tx[1], 10); }
  }
  return out;
}

/** Метка в плечо звонка: meta.rtp_one_way / rtp_rx / rtp_tx / rtp_at. */
async function recordOneWay(db, info) {
  const uid = String(info.pbxUid || '');
  if (!uid) return;
  const ids = [String(info.pbxUid), 'pbx_' + uid, uid];
  await db.query(
    `UPDATE pbx_call_legs
        SET meta = COALESCE(meta, '{}'::jsonb)
                   || jsonb_build_object(
                        'rtp_one_way', true,
                        'rtp_rx', $2::int,
                        'rtp_tx', $3::int,
                        'rtp_at', $4::text)
      WHERE call_id = ANY($1::text[])
        AND role = 'ring'
        AND started_at > NOW() - INTERVAL '30 minutes'`,
    [ids, info.rx || 0, info.tx || 0, String(info.at || '')]
  );
}

/**
 * Один проход телеметрии.
 *
 * @param {object} deps
 * @param {import('pg').Pool} deps.db
 * @param {object} deps.ami
 * @param {Map<string, {channel:string, pbxUid:string, userId:number}>} deps.activeChannels
 * @returns {Promise<{checked:number, oneWay:Array}>}
 */
async function sampleRtp({ db, ami, activeChannels }) {
  const result = { checked: 0, oneWay: [] };
  if (!db || !ami || typeof ami.cliCommand !== 'function') return result;
  if (!activeChannels || !activeChannels.size) return result;

  let stats;
  let channels;
  try {
    stats = parseChannelStats(await ami.cliCommand('pjsip show channelstats', { timeoutMs: 3500 }));
    if (!stats.size) return result;
    const res = await ami.coreShowChannels({ timeoutMs: 3500 });
    channels = res.List || [];
  } catch (_) {
    return result;
  }

  /** @type {Map<string, string>} канал → Linkedid */
  const linked = new Map();
  for (const ch of channels) {
    const name = String(ch.Channel || '');
    const lid = String(ch.Linkedid || '');
    if (name && lid) linked.set(name, lid);
  }

  const now = Date.now();
  for (const ch of channels) {
    const name = String(ch.Channel || '');
    if (!name) continue;
    const st = stats.get(name);
    if (!st) continue;
    const lid = linked.get(name);
    const active = lid ? activeChannels.get(lid) : null;
    if (!active) continue;

    result.checked += 1;
    const prev = seen.get(name);
    if (!prev) {
      seen.set(name, { at: now, rx: st.rx, tx: st.tx, warmupDone: false, warned: false });
      continue;
    }
    const elapsed = now - prev.at;
    if (!prev.warmupDone && elapsed < WARMUP_MS) continue;

    const dRx = st.rx - prev.rx;
    const dTx = st.tx - prev.tx;
    const txAlive = dTx >= 1;
    const rxDead = dRx <= 0;
    const enough = st.tx >= MIN_PACKETS || st.rx >= MIN_PACKETS;

    if (enough && txAlive && rxDead && !prev.warned) {
      const oneWay = {
        pbxUid: active.pbxUid,
        channel: name,
        userId: active.userId || null,
        rx: st.rx,
        tx: st.tx,
        at: new Date().toISOString(),
      };
      result.oneWay.push(oneWay);
      console.warn(
        `[pbx] RTP ОДНОСТОРОННИЙ: ${name} (uid=${active.pbxUid}) ` +
        `tx=${st.tx} растёт, rx=${st.rx} стоит — от собеседника нет звука`
      );
      try { await recordOneWay(db, oneWay); } catch (e) {
        console.warn('[pbx] rtp telemetry write:', e.message);
      }
      seen.set(name, { at: now, rx: st.rx, tx: st.tx, warmupDone: true, warned: true });
      continue;
    }

    seen.set(name, { at: now, rx: st.rx, tx: st.tx, warmupDone: true, warned: prev.warned });
  }

  // Чистим каналы, которых уже нет: иначе карта растёт весь день.
  const alive = new Set(channels.map((c) => String(c.Channel || '')));
  for (const key of seen.keys()) if (!alive.has(key)) seen.delete(key);

  return result;
}

/** Сбросить накопленные счётчики. */
function resetRtpWatch() {
  seen.clear();
}

module.exports = {
  sampleRtp,
  parseChannelStats,
  recordOneWay,
  resetRtpWatch,
  SAMPLE_MS,
};

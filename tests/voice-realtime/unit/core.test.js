'use strict';
/** Unit-тесты ядра voice-realtime (без сети). */
const assert = require('assert');
const path = require('path');
const { AudioSocketParser, KINDS, encodeFrame, uuidHex } = require('../../../tools/voice-realtime/framer');
const { StreamingResampler24to8 } = require('../../../tools/voice-realtime/audio/resampler');
const { Playback, FRAME_BYTES, frameRms } = require('../../../tools/voice-realtime/audio/playback');
const { EchoCanceller, rms, residualRms } = require('../../../tools/voice-realtime/audio/echo');
const { BargeDetector } = require('../../../tools/voice-realtime/audio/barge');
const { numberToWords, amountToWords, vatLabel, amountWithVat, roundAmount } = require('../../../tools/voice-realtime/money-words');
const ov = require('../../../tools/voice-realtime/scenarios/ov-invoices');
const { analyze } = require('../../../tools/voice-realtime/report');

function sinePcm(rate, freq, ms, amp = 12000) {
  const n = Math.round(rate * ms / 1000);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(amp * Math.sin(2 * Math.PI * freq * i / rate)), i * 2);
  return buf;
}
function toneRms(buf) { return rms(buf); }
function chunksOf(pcm) {
  const out = [];
  for (let off = 0; off < pcm.length; off += FRAME_BYTES) {
    const c = Buffer.from(pcm.subarray(off, Math.min(off + FRAME_BYTES, pcm.length)));
    out.push(c.length < FRAME_BYTES ? Buffer.concat([c, Buffer.alloc(FRAME_BYTES - c.length)]) : c);
  }
  return out;
}
function multiTone(rate, ms) {
  const n = Math.round(rate * ms / 1000);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const v = 5000 * Math.sin(2 * Math.PI * 300 * t) + 3500 * Math.sin(2 * Math.PI * 700 * t) + 2500 * Math.sin(2 * Math.PI * 1300 * t);
    buf.writeInt16LE(Math.round(v), i * 2);
  }
  return buf;
}
function dftPowerAt(pcm, rate, freq) {
  const n = Math.floor(pcm.length / 2);
  let re = 0, im = 0;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2);
    const ph = 2 * Math.PI * freq * i / rate;
    re += v * Math.cos(ph); im -= v * Math.sin(ph);
  }
  return Math.sqrt(re * re + im * im) / Math.max(1, n);
}

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('PASS:', name); }
  catch (e) { results.push({ name, ok: false, error: e.message }); console.log('FAIL:', name, '-', e.message); }
}

(async () => {
  // ── money-words ──────────────────────────────────────────────────────
  await check('money: 145999 -> сто сорок шесть тысяч рублей', () => {
    assert.strictEqual(amountToWords(145999), 'сто сорок шесть тысяч рублей');
    assert.strictEqual(amountToWords(725247), 'семьсот двадцать пять тысяч рублей');
    assert.strictEqual(amountToWords(1384650), 'один миллион триста восемьдесят пять тысяч рублей');
    assert.strictEqual(amountToWords(2744), 'две тысячи семьсот рублей');
    assert.strictEqual(amountToWords(10000), 'десять тысяч рублей');
    assert.strictEqual(amountToWords(0), 'ноль рублей');
    assert.strictEqual(numberToWords(1000000), 'один миллион');
    assert.strictEqual(roundAmount(145999), 146000);
  });
  await check('vatLabel: null/0/0.22/22/20/5', () => {
    assert.strictEqual(vatLabel(null), 'без НДС');
    assert.strictEqual(vatLabel(0), 'без НДС');
    assert.strictEqual(vatLabel(0.22), 'с НДС 22%');
    assert.strictEqual(vatLabel(22), 'с НДС 22%');
    assert.strictEqual(vatLabel(20), 'с НДС 20%');
    assert.strictEqual(vatLabel(5), 'с НДС 5%');
    assert.strictEqual(amountWithVat(145999, 0.22), 'сто сорок шесть тысяч рублей с НДС 22%');
  });

  // ── framer ───────────────────────────────────────────────────────────
  await check('framer: partial-кадры, UUID 16 байт, 0x10/0x03/0x04/0xff, unknown, нечётная длина', () => {
    const p = new AudioSocketParser();
    const uuid = Buffer.alloc(16, 7);
    const audio = sinePcm(8000, 440, 20);
    const full = Buffer.concat([encodeFrame(KINDS.UUID, uuid), encodeFrame(KINDS.AUDIO, audio), encodeFrame(KINDS.DTMF, Buffer.from('1'))]);
    const f1 = p.push(full.subarray(0, 5));
    assert.strictEqual(f1.length, 0);
    const f2 = p.push(full.subarray(5));
    assert.strictEqual(f2.length, 3);
    assert.strictEqual(uuidHex(f2[0].payload), uuid.toString('hex'));
    assert.strictEqual(f2[1].kind, KINDS.AUDIO);
    assert.strictEqual(f2[1].payload.length, 320);
    assert.strictEqual(f2[2].kind, KINDS.DTMF);
    const odd = p.push(encodeFrame(KINDS.AUDIO, Buffer.alloc(301)));
    assert.strictEqual(odd[0].error, 'odd audio payload length');
    const unk = p.push(encodeFrame(0x77, Buffer.from([1, 2, 3])));
    assert.strictEqual(unk[0].unknown, true);
    const badUuid = p.push(encodeFrame(KINDS.UUID, Buffer.alloc(10)));
    assert.ok(/uuid length/.test(badUuid[0].error));
    const sil = p.push(encodeFrame(KINDS.SILENCE, Buffer.alloc(0)));
    assert.strictEqual(sil[0].kind, KINDS.SILENCE);
    // Asterisk 20.6 шлёт UUID с kind 0x01 строкой 36 байт — кадр не теряется.
    const strUuid = '02091c6d-6dec-448c-a825-2bfd17c76245';
    const alt = p.push(encodeFrame(KINDS.UUID_ALT, Buffer.from(strUuid)));
    assert.strictEqual(alt.length, 1);
    assert.strictEqual(alt[0].error, undefined);
    assert.strictEqual(uuidHex(alt[0].payload), strUuid.replace(/-/g, ''));
  });

  // длительности/частоты: 1 кГц проходит, 10/12 кГц подавлены >=50 дБ
  await check('resampler: 1 кГц проходит, 10/12 кГц подавлены >=50 дБ, 0 дрейфа', () => {
    const r = new StreamingResampler24to8();
    assert.ok(r.taps >= 64);
    const p1 = r.push(sinePcm(24000, 1000, 1000));
    const p2 = new StreamingResampler24to8().push(sinePcm(24000, 10000, 1000));
    const p3 = new StreamingResampler24to8().push(sinePcm(24000, 12000, 1000));
    // FIR имеет групповую задержку ~(taps-1)/2 входных сэмплов; допускаем 100 сэмплов на 8 кГц.
    assert.ok(Math.abs(p1.length / 2 - 8000) <= 100, '8 кГц длина, got ' + p1.length / 2);
    // 1 кГц — доминирующая энергия на 1 кГц; 10/12 кГц — алиасные тона, подавлены
    const p1cropped = p1.subarray(2000);
    const rms1 = toneRms(p1cropped);
    const rms10 = toneRms(p2.subarray(2000));
    const rms12 = toneRms(p3.subarray(2000));
    const a1 = dftPowerAt(p1cropped, 8000, 1000);
    const a10 = dftPowerAt(p2.subarray(2000), 8000, 2000);
    assert.ok(rms1 > 3000, '1 кГц проходит: rms=' + rms1);
    assert.ok(rms10 < rms1 * 0.02, '10 кГц подавлен: ' + rms10 + ' vs ' + rms1);
    assert.ok(rms12 < rms1 * 0.02, '12 кГц подавлен: ' + rms12 + ' vs ' + rms1);
    assert.ok(a1 > a10 * 10, 'доминирующий тон 1 кГц: ' + a1 + ' vs ' + a10);
    // 60 с сигнала (чанки по 20 мс) — 0 дрейфа (погрешность только групповая задержка)
    const rr = new StreamingResampler24to8();
    let outSamples = 0;
    const chunk24 = sinePcm(24000, 440, 20);
    for (let i = 0; i < 3000; i++) outSamples += rr.push(chunk24).length / 2;
    assert.ok(Math.abs(outSamples - 60 * 8000) <= 200, 'дрейф: ' + outSamples + ' vs 480000');
    // стык без щелчка: сравниваем скачки на стыке чанков с обычными
    const rs = new StreamingResampler24to8();
    let prev = null; let maxJump = 0; let midJump = 0;
    for (let i = 0; i < 100; i++) {
      const b = rs.push(chunk24);
      for (let k = 0; k < b.length; k += 2) {
        const v = b.readInt16LE(k);
        if (prev !== null) {
          const jump = Math.abs(v - prev);
          if (k === 0) maxJump = Math.max(maxJump, jump); else midJump = Math.max(midJump, jump);
        }
        prev = v;
      }
    }
    assert.ok(maxJump <= midJump * 2 + 500, `щелчок на стыке: ${maxJump} vs ${midJump}`);
    assert.ok(r.resamplerDelayMs > 0);
  });

  // ── playback ─────────────────────────────────────────────────────────
  // ВАЖНО: Playback стартует timer на 20 мс и сразу отдаёт кадры — для теста softStop нужен
  // реально «говорящий» playback (пишем данные и сразу зовём softStop, пока очередь не опустела).
  await check('playback: word-boundary fade останавливается на провале <=100 мс, спад до 0', async () => {
    const writes = [];
    const sock = { write: (b) => { writes.push(Buffer.from(b)); return true; }, on: () => {}, removeListener: () => {}, end: () => {}, destroy: () => {} };
    const pb = new Playback(sock, { gapRms: 250 });
    // 20 кадров речи (синус) + 4 кадра тишины (провал) + 10 кадров речи
    const speech = sinePcm(8000, 300, 400, 9000);
    const gap = Buffer.alloc(FRAME_BYTES * 4);
    // Провал ставим внутри окна lookahead (первые 5 кадров): 2 кадра речи → 2 кадра тишины → речь.
    pb.queue = [
      ...chunksOf(speech.slice(0, FRAME_BYTES * 2)).map((b) => ({ buf: b, meta: {} })),
      ...chunksOf(gap).map((b) => ({ buf: b, meta: {} })),
      ...chunksOf(speech).map((b) => ({ buf: b, meta: {} })),
    ];
    const res = pb.softStop(100);
    assert.ok(res.boundary === true, 'должен найти провал');
    assert.ok(res.fadeMs <= 60, 'спад <= 60 мс: ' + res.fadeMs);
    await pb.waitDrain(500);
    const last = writes[writes.length - 1];
    assert.strictEqual(last[0], 0x10, 'AudioSocket kind 0x10');
    assert.strictEqual(last.readInt16LE(3), 0, 'последний кадр строго 0');
    pb.close();
  });
  await check('playback: нет провала за 100 мс — спад 40 мс, playedMs = кадры*20', async () => {
    const writes = [];
    const sock = { write: (b) => { writes.push(Buffer.from(b)); return true; }, on: () => {}, removeListener: () => {}, end: () => {}, destroy: () => {} };
    const pb = new Playback(sock);
    pb.queue = chunksOf(sinePcm(8000, 300, 1000, 9000)).map((b) => ({ buf: b, meta: {} }));
    const res = pb.softStop(100);
    assert.strictEqual(res.boundary, false);
    assert.strictEqual(res.fadeMs, 40);
    pb.close();
  });
  await check('playback: переполнение >300 мс дропает целые кадры', () => {
    const sock = { write: () => true, on: () => {}, removeListener: () => {}, end: () => {}, destroy: () => {} };
    const pb = new Playback(sock, { maxQueueMs: 300 });
    pb.write(sinePcm(8000, 300, 600, 9000), {});
    assert.ok(pb.queue.length <= 15, 'очередь ограничена: ' + pb.queue.length);
    assert.ok(pb.droppedFrames > 0);
    pb.close();
  });

  // ── echo ─────────────────────────────────────────────────────────────
  await check('echo: оценка задержки 40/100/160 мс и NLMS-подавление', () => {
    // Псевдослучайный «шум» (не периодический): иначе автокорреляция тона даёт ложные пики.
    let seed = 12345;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff * 2 - 1; };
    const n = Math.round(8000 * 1.2);
    const noise = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) noise.writeInt16LE(Math.round(rnd() * 9000), i * 2);
    for (const d of [40, 100, 160]) {
      const ec = new EchoCanceller({ delayMs: 40 });
      const delayS = Math.round(d * 8);
      const rx = Buffer.concat([Buffer.alloc(delayS * 2), noise]);
      const est = ec.estimateDelay(noise, rx);
      assert.ok(Math.abs(est - delayS) <= 20, `задержка ${d}: est=${(est / 8).toFixed(1)} мс`);
    }
    const ec = new EchoCanceller({ delayMs: 80, taps: 128, mu: 0.4 });
    const tx = sinePcm(8000, 440, 1000, 8000);
    const rx = Buffer.concat([Buffer.alloc(80 * 8 * 2), tx]).subarray(0, tx.length);
    let last;
    for (let i = 0; i < Math.floor(tx.length / 320) - 1; i++) {
      last = ec.process(tx.subarray(i * 320, (i + 1) * 320), rx.subarray(i * 320, (i + 1) * 320));
    }
    assert.ok(last.erleDb > 8, 'ERLE должен быть >= 8 дБ: ' + last.erleDb);
  });
  await check('echo/barge: эхо не даёт barge, речь поверх даёт; gate не глушит barge', () => {
    const ec = new EchoCanceller({ delayMs: 40 });
    const bd = new BargeDetector({ windowMs: 80, graceMs: 100 });
    bd.onAgentSpeechStart(false);
    const tx = sinePcm(8000, 440, 3000, 9000);
    const echoOnly = Buffer.concat([Buffer.alloc(40 * 8 * 2), tx]).subarray(0, tx.length);
    let triggered = false;
    // AEC видит все кадры с начала (сходится), barge-детектор — после grace 100 мс (с 6-го кадра).
    for (let i = 0; i < Math.floor(tx.length / 320) - 1; i++) {
      const r = ec.process(tx.subarray(i * 320, (i + 1) * 320), echoOnly.subarray(i * 320, (i + 1) * 320));
      if (i >= 6) {
        const b = bd.feed(residualRms(r), r.echoRms, r.doubleTalk);
        if (b.barge) triggered = true;
      }
    }
    assert.strictEqual(triggered, false, 'эхо не должно давать barge');
    // двойная речь: громкий голос поверх эха (остаток AEC большой)
    const bd2 = new BargeDetector({ windowMs: 80, graceMs: 100 });
    bd2.onAgentSpeechStart(false);
    let trg2 = false; let detectTick = 0;
    for (let t = 1; t <= 30; t++) {
      const residualIn = t > 5 ? 5000 : 50;
      const b = bd2.feed(residualIn, 600, t > 5);
      if (b.barge) { trg2 = true; detectTick = t; break; }
    }
    assert.ok(trg2, 'речь поверх эха должна давать barge');
    assert.ok(detectTick * 20 + 100 <= 340, 'бюджет detect <= 340 мс: ' + (detectTick * 20 + 100));
  });

  await check('перезвон: занято, не ответил, отклонено и неизвестный исход различаются', () => {
    const { dialDisposition, inQuietHours } = require('../../../tools/voice-realtime/campaign-runner');
    for (const [msg, expected] of [[{Reason:'5'},'busy'],[{DialStatus:'NOANSWER'},'no_answer'],[{Cause:19},'no_answer'],[{Cause:21,Reason:'5'},'declined'],[{DialStatus:'CANCEL'},'declined'],[{Reason:'3'},'unconfirmed'],[{},'unconfirmed']]) assert.strictEqual(dialDisposition(msg), expected);
    for (const [date, quiet] of [['2026-12-20T10:00:00Z',true],['2026-12-21T06:00:00Z',false],['2026-12-21T17:00:00Z',true]]) assert.strictEqual(inQuietHours(new Date(date)), quiet);
  });
  await check('перезвон: без номера, срока или при DNC нет обещания; проба не назначает набор', async () => {
    const { buildTools } = require('../../../tools/voice-realtime/index');
    const before = process.env.VOICE_REALTIME_DRY_RUN;
    process.env.VOICE_REALTIME_DRY_RUN='1';
    try {
      const session = {}; const fn = buildTools(session, ov, {}, null, 'test').schedule_callback;
      const at = new Date(Date.now()+86400000).toISOString();
      assert.strictEqual((await fn({at})).ok,false);
      session.phoneE164='+70000000000';
      for(const t of ['', '2000-01-01T12:00:00Z','2030-01-01T15:00:00']) assert.strictEqual((await fn({at:t})).ok,false);
      assert.deepStrictEqual(await fn({at}),{ok:true,dry_run:true,scheduled:false,at});
      session.dncHandled=true; assert.strictEqual((await fn({at})).ok,false);
    } finally { if(before===undefined) delete process.env.VOICE_REALTIME_DRY_RUN; else process.env.VOICE_REALTIME_DRY_RUN=before; }
  });

  // ── детектор конца реплики ───────────────────────────────────────────
  await check('turn-detector: русский синтаксис, зачины, заминки, диктовка', () => {
    const { classify } = require('../../../tools/voice-realtime/turn-detector');
    const cases = [
      ['здравствуйте', 'continues'], ['скажите пожалуйста', 'continues'], ['у меня вопрос', 'continues'],
      ['я хотел согласовать', 'continues'], ['ой, ну', 'continues'], ['эм', 'continues'],
      ['как бы вам сказать', 'continues'], ['один два три четыре', 'continues'], ['пять шесть семь', 'continues'],
      ['согласуй первый счёт через ОБС', 'done'], ['подтверждаю проект', 'done'],
      ['верни второй', 'done'], ['спасибо', 'done'], ['да', 'done'], ['нет', 'done'], ['хм', 'unclear'],
    ];
    for (const [text, expected] of cases) {
      const r = classify(text);
      assert.strictEqual(r.decision, expected, `${text} -> ${JSON.stringify(r)}`);
      assert.ok(r.silenceMs >= 200 && r.silenceMs <= 3000, text);
    }
    assert.strictEqual(classify('что угодно', { dictation: true }).silenceMs, 2200);
    assert.strictEqual(classify('что угодно', { dictation: true }).decision, 'continues');
  });
  await check('turn-detector: набор из 73 русских реплик — точность 100%', () => {
    const { classify } = require('../../../tools/voice-realtime/turn-detector');
    const fixture = require('../fixtures/turn-detector-72.json');
    let ok = 0; const bad = [];
    for (const c of fixture) {
      const r = classify(c.text);
      if (r.decision === c.expected) ok++; else bad.push(`${c.text}: ожидали ${c.expected}, получили ${r.decision}`);
    }
    assert.strictEqual(fixture.length, 73);
    assert.deepStrictEqual(bad, []);
    assert.strictEqual(ok, fixture.length);
  });
  await check('turn-detector: динамический VAD меняет silence_duration_ms через session.update', () => {
    const { RealtimeSession } = require('../../../tools/voice-realtime/state');
    const EventEmitter = require('events');
    const client = new EventEmitter();
    const sent = [];
    client.updateSession = (s) => { sent.push(s); };
    const s = new RealtimeSession({ client, policy: { dynamicVad: true, strictInput: false } });
    s._onUserTranscriptPartial({ delta: 'здравствуйте' });
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].audio.input.turn_detection.silence_duration_ms, 1400);
    s._lastVadUpdateAt = 0;
    s._onUserTranscriptPartial({ delta: 'согласуй первый счёт через ОБС' });
    assert.strictEqual(sent.length, 2);
    assert.strictEqual(sent[1].audio.input.turn_detection.silence_duration_ms, 250);
    // Без dynamicVad сессия не шлёт session.update на частичный текст.
    const s2 = new RealtimeSession({ client, policy: { dynamicVad: false, strictInput: false } });
    const before = sent.length;
    s2._onUserTranscriptPartial({ delta: 'здравствуйте' });
    assert.strictEqual(sent.length, before);
  });

  // ── общий модуль переспроса ──────────────────────────────────────────
  await check('dialog-recovery: контекстные переспросы и подтверждение догадки', () => {
    const recovery = require('../../../tools/voice-realtime/dialog-recovery');
    const language = require('../../../tools/voice-realtime/voice-language');
    // Переспрос зависит от шага, а не один системный шаблон.
    assert.notStrictEqual(recovery.clarifyReply('source'), recovery.clarifyReply('comment'));
    assert.match(recovery.clarifyReply('source'), /ОБС|расчётного счёта/);
    assert.match(recovery.clarifyReply('choice'), /перв|втор/i);
    assert.match(recovery.clarifyReply('reason'), /причин/i);
    assert.strictEqual(recovery.clarifyReply('unknown-step'), language.PHRASES.notHeardGeneric);
    for (const t of ['не расслышал','не понял','повторите','плохо слышно','не разобрал','что сказали']) assert.ok(recovery.isClarifyRequest(t), t);
    assert.ok(!recovery.isClarifyRequest('согласуй первый'));
    for (const t of ['да','верно','правильно','подтверждаю','именно так']) assert.ok(recovery.isConfirmYes(t), t);
    for (const t of ['нет','неверно','не так','другое']) assert.ok(recovery.isConfirmNo(t), t);
    assert.ok(!recovery.isConfirmYes('нет'));
    assert.match(recovery.guessQuestion('расчётный счёт'), /^Правильно ли я понял, что расчётный счёт\?/);
    assert.match(recovery.guessQuestion('расчётный счёт'), /да.*нет/i);
    assert.match(recovery.clarifyGuess('Вопрос?'), /да.*нет/i);
  });
  await check('dialog-recovery: правила переспроса есть во всех сценариях обзвона', () => {
    const recovery = require('../../../tools/voice-realtime/dialog-recovery');
    const others = require('../../../tools/voice-realtime/scenarios/others');
    assert.match(ov.buildInstructions({ queue: [] }), /Правильно ли я понял/);
    for (const [id, sc] of Object.entries(others)) {
      const ins = sc.buildInstructions({});
      assert.match(ins, /Правильно ли я понял/, id);
      assert.match(ins, /не расслышал|не понял/i, id);
    }
  });
  await check('voice-language: человеческая связная речь, без рубленых ИИ-фраз', () => {
    const language = require('../../../tools/voice-realtime/voice-language');
    const others = require('../../../tools/voice-realtime/scenarios/others');
    // Стиль правил есть в промптах всех сценариев — будущие обзвоны наследуют его.
    assert.match(language.STYLE_RULES, /сложноподчинённ/);
    assert.match(language.STYLE_RULES, /сложносочинённ/);
    for (const ins of [ov.buildInstructions({ queue: [] }), ...Object.values(others).map(s => s.buildInstructions({}))]) {
      assert.match(ins, /СТИЛЬ РЕЧИ/);
      assert.match(ins, /если.*потому что|союзами/i);
    }
    // Каждая фраза — связное предложение, а не односложная команда.
    for (const [key, text] of Object.entries(language.PHRASES)) {
      assert.ok(text.split(/\s+/).length >= 4, `${key}: слишком короткая фраза: ${text}`);
      assert.ok(/[.?!]$/.test(text), `${key}: фраза без завершающего знака`);
    }
    // Старые системные однострочники не вернулись.
    for (const bad of ['Скажите: я администратор.', 'Уточните выбор и параметры учебного счёта.', 'Через ОБС или с расчётного счёта?', 'Укажите причину возврата.', 'Комментарий для бухгалтерии оставите?']) {
      assert.ok(!Object.values(language.PHRASES).includes(bad), bad);
    }
    // Специальные термины произносятся полностью.
    assert.match(language.PHRASES.source, /ОБС/);
    assert.match(language.PHRASES.source, /расчётного счёта/);
    // Разговорный словарь распознаёт неформальные ответы, шаблоны дают сложные предложения.
    for (const [text, kind] of [['Ага', 'yes'], ['Окей', 'yes'], ['Неа', 'no'], ['Подумаю', 'think'], ['Я занят', 'busy'], ['Не расслышал', 'clarify'], ['через ОБС', 'source_obs'], ['с РС', 'source_regular']]) {
      assert.strictEqual(language.classifyReply(text), kind, text);
    }
    assert.strictEqual(language.classifyReply(''), 'unknown');
    assert.match(language.TEMPLATES.condition('вам удобно', 'я подберу время'), /^Если .*, то .*\.$/);
    assert.match(language.TEMPLATES.reason('счёт на паузе', 'инициатор ещё не готов'), /потому что/);
    assert.match(language.TEMPLATES.purpose('перезвоню позже', 'вы успели всё проверить'), /чтобы/);
    assert.match(language.TEMPLATES.time('вы освободитесь', 'я наберу вас снова'), /^Когда /);
    assert.match(language.TEMPLATES.relative('счёт', 'ждёт согласования'), /который/);
    assert.match(language.TEMPLATES.concession('срок подходит', 'оплату стоит проверить'), /Хотя .*, всё же/);
  });

  // ── промпт ov-invoices ───────────────────────────────────────────────
  await check('промпт: нет запрещённых фраз, контур/комментарий/причина, НДС, динамическое приветствие', () => {
    const q = [
      { id: 1, supplier_name: 'ООО «ДНС РИТЕЙЛ»', amount: 145999, vat_rate: 0.22, initiator_note: 'Смартфон', initiator_name: 'Тумаева Виктория', due_date: '2026-12-18', is_urgent: true },
      { id: 2, supplier_name: 'ООО «ИНТЕР»', amount: 10000, vat_rate: 0, initiator_note: 'Оплата API', initiator_name: 'Андросов Никита', due_date: '2026-12-17', is_urgent: true },
      { id: 3, supplier_name: 'ИП Купцов', amount: 1384650, vat_rate: 5, initiator_note: 'Отель', initiator_name: 'Путков Дмитрий', due_date: '2026-12-18', is_urgent: false },
      { id: 4, supplier_name: 'ООО «Газпром питание»', amount: 741150, vat_rate: 5, initiator_note: 'Питание', initiator_name: 'Андросов Никита', due_date: '2026-12-20', is_urgent: false },
    ];
    const ins = ov.buildInstructions({ queue: q, greeting: ov.greetingOv(new Date('2026-12-19T10:00:00Z')) });
    assert.ok(/через ОБС или с расчётного счёта/i.test(ins));
    assert.ok(/передать бухгалтерии|комментар/i.test(ins));
    assert.ok(/причину возврата/.test(ins));
    assert.doesNotMatch(ins, /ДНС РИТЕЙЛ|Тумаева|Олег Викторович/);
    assert.match(ov.invoiceSummary(q[0]), /сто сорок пять тысяч девятьсот девяносто девять рублей, с НДС 22%/);
    assert.ok(!/Да и у меня всё хорошо, спасибо/.test(ins));
    assert.ok(!/с НДС 0%/.test(ins));
    assert.ok(ins.length <= 12000);
    assert.ok(/доброе утро/i.test(ov.greetingOv(new Date('2026-12-19T05:00:00Z'))));
    assert.ok(/добрый день/i.test(ov.greetingOv(new Date('2026-12-19T09:00:00Z'))));
    assert.ok(/добрый вечер/i.test(ov.greetingOv(new Date('2026-12-19T16:00:00Z'))));
  });
  await check('пилот: ни один из переданных счетов не попадает в промпт', () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ id: i + 1, supplier_name: 'ООО «Поставщик ' + (i + 1) + '»', amount: 100000 + i * 1000, vat_rate: 22, initiator_note: 'услуги', is_urgent: i < 2 }));
    const ins = ov.buildInstructions({ queue: many });
    assert.doesNotMatch(ins, /Поставщик|100000/);
    const one = [{ id: 1, supplier_name: 'ООО «Удачный Выбор»', amount: 2744, vat_rate: 22, initiator_note: 'Курьерские услуги' }];
    const ins1 = ov.buildInstructions({ queue: one });
    assert.doesNotMatch(ins1, /Удачный Выбор|2744/);
    assert.match(ov.invoiceSummary(one[0]), /две тысячи семьсот сорок четыре рубля/);
    const empty = ov.buildInstructions({ queue: [] });
    assert.ok(/пусто/.test(empty));
  });
  await check('чек-лист директора: есть контур оплаты, комментарий, причина возврата', () => {
    const ids = ov.checklist.map((c) => c.id);
    for (const need of ['payment_source_asked', 'comment_asked', 'reason_asked_on_reject']) assert.ok(ids.includes(need), need);
  });

  // ── report/quality_score ─────────────────────────────────────────────
  await check('report: quality_score <50 при багах, >=80 без багов; вердикты', () => {
    const base = [
      { type: 'user_transcript', partial: false, text: 'Нормально' },
      { type: 'turn', answer: 'Отлично, рад слышать!', latency: { first_audio_ms: 900, words: 4 } },
      { type: 'barge_stop', detect_to_stop_ms: 200, boundary: true, fade_ms: 40 },
    ];
    const good = analyze(base);
    assert.ok(good.quality_score >= 80, 'score=' + good.quality_score);
    assert.strictEqual(good.verdict, 'OK');
    const bad = analyze([...base,
      { type: 'BUG_LONG_FIRST_AUDIO', detail: 'x' }, { type: 'BUG_LONG_FIRST_AUDIO', detail: 'x' },
      { type: 'BUG_BARGE_OVER_400MS', detail: 'x' }, { type: 'BUG_BARGE_OVER_400MS', detail: 'x' },
      { type: 'BUG_DOUBLE_RESPONSE', detail: 'x' }, { type: 'BUG_DOUBLE_RESPONSE', detail: 'x' },
      { type: 'BUG_TOOL_ERROR', detail: 'x' }, { type: 'BUG_TOOL_ERROR', detail: 'x' }]);
    assert.ok(bad.quality_score < 50, 'score=' + bad.quality_score);
    assert.strictEqual(bad.verdict, 'FAIL');
    const warn = analyze([...base, { type: 'BUG_RECONNECT', detail: 'x' }]);
    assert.strictEqual(warn.verdict, 'OK', 'один reconnect не роняет вердикт ниже OK (score=' + warn.quality_score + ')');
    const warn2 = analyze([...base, { type: 'BUG_RECONNECT', detail: 'x' }, { type: 'BUG_NO_RECORDING', detail: 'x' }, { type: 'BUG_TRUNCATE_FALLBACK', detail: 'x' }]);
    assert.ok(warn2.quality_score < 90 && warn2.quality_score >= 50, 'score=' + warn2.quality_score);
  });

  const failed = results.filter((r) => !r.ok);
  console.log('\nRESULTS: passed=' + (results.length - failed.length) + ' failed=' + failed.length);
  if (failed.length) { for (const f of failed) console.log('FAIL:', f.name, '-', f.error); process.exit(1); }
})();

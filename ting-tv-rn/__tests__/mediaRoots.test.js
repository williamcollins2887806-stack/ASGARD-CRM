'use strict';

/**
 * D-417..D-421: корни «на ТВ не видно видео, микрофон молчит».
 *
 * Все выводы сделаны по реальному логу с телека (комната 988155), а не по
 * догадкам. Каждый тест фиксирует конкретный корень, чтобы он не вернулся.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

const meeting = read('src/MeetingScreen.js');
const meetingCode = strip(meeting);
const tile = read('src/Tile.js');
const tileCode = strip(tile);

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push({ name, ok: true });
  } catch (e) {
    checks.push({ name, ok: false, error: e.message });
  }
}

/* D-417. zOrder.
   Нативная реализация WebRTCView.java: 0 — под окном, 1 — media overlay НАД
   окном, 2 — поверх всего. При 0 видео уходило под подложку плитки. */
check('D-417: RTCView не рисуется с zOrder=0', () => {
  assert.ok(!/zOrder=\{0\}/.test(tileCode), 'zOrder=0 снова спрячет видео под подложкой');
  assert.ok(/zOrder=\{videoZ\}/.test(tileCode), 'zOrder должен идти из пропса');
  assert.ok(/typeof zOrder === 'number' \? zOrder : 1/.test(tileCode), 'дефолт должен быть 1 (media overlay)');
});

check('D-417: подпись вынесена из области видео', () => {
  /* SurfaceView при zOrder>=1 рисуется ПОВЕРХ React Native UI: подпись,
     лежащая на видео, была бы скрыта. Поэтому у неё отдельная полоса. */
  assert.ok(/videoWrap/.test(tileCode), 'нет обёртки видео');
  const barBlock = tileCode.slice(tileCode.indexOf('bar: {'), tileCode.indexOf('bar: {') + 300);
  assert.ok(!/position: 'absolute'/.test(barBlock), 'подпись всё ещё absolute поверх видео');
});

/* D-418. Сторож микрофона.
   Из лога: в 11:56 микрофон был muted:false/enabled:true, к 12:06 стал
   muted:true — его замьютили во время сессии, без участия пользователя. */
check('D-418: есть сторож, возвращающий микрофон', () => {
  assert.ok(/isMuted === true/.test(meetingCode), 'сторож не проверяет isMuted');
  assert.ok(/setMicrophoneEnabled\(true/.test(meetingCode), 'сторож не восстанавливает микрофон');
  assert.ok(/setInterval\(checkMic/.test(meetingCode), 'сторож не запущен по таймеру');
});

/* D-419. Честный индикатор.
   Костя: «индикатор показывает использование, хотя микрофон не работает». */
check('D-419: док получает факт из треков, а не локальный стейт', () => {
  assert.ok(/micLive/.test(meetingCode), 'нет micLive из localParticipant');
  assert.ok(/camLive/.test(meetingCode), 'нет camLive из localParticipant');
  assert.ok(/micOn=\{micLive\}/.test(meetingCode), 'док всё ещё кормится локальным стейтом');
  assert.ok(/camOn=\{camLive\}/.test(meetingCode), 'камера в доке не из факта');
});

/* D-420. Псевдо-deviceId.
   На прошивке TCL enumerateDevices отдаёт deviceId "0" с label "100".
   Передача такой строки в getUserMedia даёт OverconstrainedError. */
check('D-420: заглушка deviceId отбрасывается', () => {
  assert.ok(/function isFakeDeviceId/.test(meetingCode), 'нет isFakeDeviceId');
  /* Фильтр в pickCameraId. */
  assert.ok(/cams\.find\([\s\S]{0,120}!isFakeDeviceId\(d\.deviceId\)/.test(meetingCode),
    'фильтр не применён при первичном выборе камеры');
  /* Фильтр в toggleCam (внутри стрелки, поэтому проверяем по устройству). */
  assert.ok(/d\.kind === 'videoinput' && d\.deviceId && !isFakeDeviceId\(d\.deviceId\)/.test(meetingCode),
    'фильтр не применён в toggleCam');
});

check('D-420: isFakeDeviceId ловит "0", "default" и числа', () => {
  const src = meeting.slice(meeting.indexOf('function isFakeDeviceId'));
  const body = src.slice(0, src.indexOf('\n}') + 2);
  /* Прогоняем саму функцию из исходника — проверяем поведение, не текст. */
  // eslint-disable-next-line no-new-func
  const fn = new Function(body + '\nreturn isFakeDeviceId;')();
  assert.strictEqual(fn('0'), true, '"0" должна считаться заглушкой');
  assert.strictEqual(fn('default'), true, '"default" — заглушка');
  assert.strictEqual(fn(''), true, 'пустая строка — заглушка');
  assert.strictEqual(fn('100'), true, 'число — номер устройства, не id');
  assert.strictEqual(fn('a1b2c3d4e5f6a7b8'), false, 'настоящий id не должен отбрасываться');
});

/* D-421. Перерисовка при приходе трека.
   useMemo по ссылке на массив не видит смену publication.track. */
check('D-421: memo зависит от подписи треков, а не только от массива', () => {
  assert.ok(/tracksSignature/.test(meetingCode), 'нет подписи состояния треков');
  assert.ok(/tracksSignature,/.test(meetingCode) || /tracksSignature\]/.test(meetingCode),
    'подпись не попала в зависимости memo');
});

describe('ТВ: корни медиа (D-417..D-421)', () => {
  it('все корни закрыты', () => {
    const failed = checks.filter((c) => !c.ok);
    const report = checks
      .map((c) => (c.ok ? `PASS ${c.name}` : `FAIL ${c.name} — ${c.error}`))
      .join('\n');
    console.log(report);
    console.log(`\nD-417..D-421: ${checks.length - failed.length}/${checks.length} проверок`);
    assert.strictEqual(
      failed.length,
      0,
      `провалено ${failed.length} из ${checks.length}:\n` +
        failed.map((c) => `  - ${c.name}: ${c.error}`).join('\n'),
    );
  });
});

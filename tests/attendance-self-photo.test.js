#!/usr/bin/env node
'use strict';
/**
 * Самостоятельная загрузка фото рабочим.
 *
 * Живой сервис лиц здесь не зовём: подменяем разбор кадра и создание
 * шаблона. Тест ловит отказ без записи, запись кропа и запрет эталона
 * без согласия.
 *
 * Запуск: node tests/attendance-self-photo.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'self-photo-'));
process.env.UPLOAD_DIR = TMP;
process.env.SKIP_DB = '1';

const avatar = require('../src/services/employee-avatar');
const brigade = require('../src/services/attendance/brigade');
const photo = require('../src/services/attendance/photo');

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]);
const webp = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from('WEBP'),
]);
const crop = Buffer.concat([jpeg, Buffer.from('biometric-crop')]);

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass++;
  } catch (e) {
    fail++;
    console.log('FAIL  ' + name + '\n      ' + e.message);
  }
}

function loadSelfPhoto() {
  const resolved = require.resolve('../src/services/attendance/self-photo');
  delete require.cache[resolved];
  return require('../src/services/attendance/self-photo');
}

function makeDb(state) {
  const db = {
    updates: [],
    query: async (sql, params) => {
      db.updates.push({ sql: String(sql), params });
      if (/UPDATE employees SET photo_url/.test(sql)) {
        state.cardUrl = params[0];
        return { rowCount: 1, rows: [] };
      }
      if (/UPDATE worker_profiles[\s\S]*SET photo_url/.test(sql)) {
        const writesUserLink = /OR user_id/.test(sql);
        if (state.profileLink === 'user' && !writesUserLink) {
          return { rowCount: 0, rows: [] };
        }
        state.profileUrl = params[0];
        return { rowCount: 1, rows: [] };
      }
      if (/FROM worker_profiles/.test(sql) && /^\s*SELECT|WITH emp AS/.test(sql) === false && /SELECT photo_url/.test(sql) && !/UPDATE/.test(sql)) {
        return { rows: state.profileUrl ? [{ photo_url: state.profileUrl, id: 1, link: 'employee' }] : [] };
      }
      if (/FROM worker_profiles/.test(sql) && !/UPDATE/.test(sql)) {
        return { rows: state.profileUrl ? [{ photo_url: state.profileUrl, id: 1, link: 'employee' }] : [] };
      }
      if (/WITH emp AS/.test(sql) || /card_url/.test(sql)) {
        return { rows: [{ photo_url: state.profileUrl || state.cardUrl || null }] };
      }
      if (/SELECT photo_url FROM employees/.test(sql)) {
        return { rows: state.cardUrl ? [{ photo_url: state.cardUrl }] : [] };
      }
      if (/SELECT active_avatar FROM employees/.test(sql)) {
        return { rows: [{ active_avatar: null }] };
      }
      return { rows: [], rowCount: 0 };
    },
    transaction: async (fn) => fn(db),
  };
  return db;
}

check('jpeg опознан', () => {
  const selfPhoto = loadSelfPhoto();
  assert.strictEqual(selfPhoto.sniffPhoto(jpeg).mime, 'image/jpeg');
});
check('png опознан', () => {
  const selfPhoto = loadSelfPhoto();
  assert.strictEqual(selfPhoto.sniffPhoto(png).mime, 'image/png');
});
check('webp опознан', () => {
  const selfPhoto = loadSelfPhoto();
  assert.strictEqual(selfPhoto.sniffPhoto(webp).mime, 'image/webp');
});
check('чужой файл отброшен', () => {
  const selfPhoto = loadSelfPhoto();
  assert.strictEqual(selfPhoto.sniffPhoto(Buffer.from('not-an-image!!')), null);
});
check('пустой буфер отброшен', () => {
  const selfPhoto = loadSelfPhoto();
  assert.strictEqual(selfPhoto.sniffPhoto(Buffer.alloc(0)), null);
});

(async () => {
  const selfPhotoUpload = loadSelfPhoto();
  const badReq = {
    async *parts() {
      yield { file: true, fieldname: 'file', filename: 'x.txt', mimetype: 'text/plain', toBuffer: async () => Buffer.from('hello world!!') };
    },
  };
  let caught = null;
  try {
    await selfPhotoUpload.readPhotoUpload(badReq);
  } catch (e) {
    caught = e;
  }
  check('текстовый файл не принимается', () => {
    assert.ok(caught);
    assert.strictEqual(caught.status, 415);
  });

  const emptyReq = {
    async *parts() {},
  };
  caught = null;
  try {
    await selfPhotoUpload.readPhotoUpload(emptyReq);
  } catch (e) {
    caught = e;
  }
  check('без файла — 400', () => {
    assert.ok(caught);
    assert.strictEqual(caught.status, 400);
  });

  const huge = Buffer.concat([jpeg, Buffer.alloc(selfPhotoUpload.MAX_PHOTO_BYTES)]);
  const hugeReq = {
    async *parts() {
      yield { file: true, fieldname: 'file', filename: 'a.jpg', mimetype: 'image/jpeg', toBuffer: async () => huge };
    },
  };
  caught = null;
  try {
    await selfPhotoUpload.readPhotoUpload(hugeReq);
  } catch (e) {
    caught = e;
  }
  check('файл больше 10 МБ — 413', () => {
    assert.ok(caught);
    assert.strictEqual(caught.status, 413);
  });

  const okReq = {
    async *parts() {
      yield { fieldname: 'employee_id', value: '999' };
      yield { file: true, fieldname: 'file', filename: 'face.jpg', mimetype: 'application/octet-stream', toBuffer: async () => jpeg };
    },
  };
  const upload = await selfPhotoUpload.readPhotoUpload(okReq);
  check('jpeg принимается даже при кривом MIME', () => {
    assert.strictEqual(upload.mime, 'image/jpeg');
    assert.ok(upload.buffer.length >= 12);
  });

  const oldUrl = '/uploads/employee_7_old.jpg';
  fs.writeFileSync(path.join(TMP, 'employee_7_old.jpg'), jpeg);

  avatar.extractFaceAvatar = async () => ({
    ok: false,
    hint: 'На снимке не видно лицо',
  });
  let selfPhoto = loadSelfPhoto();
  const badState = { cardUrl: oldUrl, profileUrl: oldUrl };
  const badDb = makeDb(badState);
  caught = null;
  try {
    await selfPhoto.saveWorkerSelfPhoto(badDb, { employeeId: 7, buffer: jpeg });
  } catch (e) {
    caught = e;
  }
  check('плохой кадр не перезаписывает фото', () => {
    assert.ok(caught);
    assert.strictEqual(caught.status, 422);
    assert.strictEqual(badState.cardUrl, oldUrl);
    assert.ok(!badDb.updates.some((u) => /UPDATE employees SET photo_url/.test(u.sql)));
    assert.ok(fs.existsSync(path.join(TMP, 'employee_7_old.jpg')));
  });

  avatar.extractFaceAvatar = async () => ({
    ok: true,
    singleFace: false,
    biometricReady: true,
    biometricBuffer: crop,
  });
  selfPhoto = loadSelfPhoto();
  const multiState = { cardUrl: oldUrl, profileUrl: oldUrl };
  const multiDb = makeDb(multiState);
  caught = null;
  try {
    await selfPhoto.saveWorkerSelfPhoto(multiDb, { employeeId: 7, buffer: jpeg });
  } catch (e) {
    caught = e;
  }
  check('два лица в кадре отклоняются', () => {
    assert.ok(caught);
    assert.strictEqual(caught.status, 422);
    assert.strictEqual(multiState.cardUrl, oldUrl);
  });

  avatar.extractFaceAvatar = async () => ({
    ok: true,
    singleFace: true,
    biometricReady: false,
    biometricBuffer: null,
    hint: 'Нужно фото анфас крупнее',
  });
  selfPhoto = loadSelfPhoto();
  const weakState = { cardUrl: oldUrl, profileUrl: oldUrl };
  const weakDb = makeDb(weakState);
  caught = null;
  try {
    await selfPhoto.saveWorkerSelfPhoto(weakDb, { employeeId: 7, buffer: jpeg });
  } catch (e) {
    caught = e;
  }
  check('слабый кадр не пишется в карточку', () => {
    assert.ok(caught);
    assert.strictEqual(caught.status, 422);
    assert.strictEqual(weakState.cardUrl, oldUrl);
  });

  let enrollCalls = 0;
  avatar.extractFaceAvatar = async () => ({
    ok: true,
    singleFace: true,
    biometricReady: true,
    biometricBuffer: crop,
    produced_by: 'local',
  });
  brigade.activeConsent = async () => null;
  brigade.enrollFromCard = async () => {
    enrollCalls += 1;
    return { ok: false, reason: 'no_consent' };
  };
  selfPhoto = loadSelfPhoto();
  const noConsentState = { cardUrl: oldUrl, profileUrl: oldUrl };
  const noConsentDb = makeDb(noConsentState);
  const savedNoConsent = await selfPhoto.saveWorkerSelfPhoto(noConsentDb, { employeeId: 7, buffer: jpeg });
  const written = fs.readdirSync(TMP).filter((name) => /^employee_7_[0-9a-f]+\.jpg$/.test(name) && name !== 'employee_7_old.jpg');
  check('без согласия фото пишется, эталон нет', () => {
    assert.strictEqual(savedNoConsent.ok, true);
    assert.strictEqual(savedNoConsent.face_enrolled, false);
    assert.strictEqual(savedNoConsent.face_reason, 'no_consent');
    assert.strictEqual(savedNoConsent.needs_consent, true);
    assert.ok(savedNoConsent.photo_url.startsWith('/uploads/employee_7_'));
    assert.strictEqual(noConsentState.cardUrl, savedNoConsent.photo_url);
    assert.strictEqual(noConsentState.profileUrl, savedNoConsent.photo_url);
    assert.strictEqual(written.length, 1);
    assert.deepStrictEqual(fs.readFileSync(path.join(TMP, path.basename(savedNoConsent.photo_url))), crop);
    assert.ok(enrollCalls >= 1);
  });

  enrollCalls = 0;
  brigade.activeConsent = async () => ({ id: 1, doc_version: '1' });
  brigade.enrollFromCard = async () => {
    enrollCalls += 1;
    return { ok: true, skipped: false };
  };
  brigade.bumpEmployeeWorks = async () => {};
  selfPhoto = loadSelfPhoto();
  const consentState = { cardUrl: null, profileUrl: null };
  const consentDb = makeDb(consentState);
  const savedConsent = await selfPhoto.saveWorkerSelfPhoto(consentDb, { employeeId: 8, buffer: jpeg });
  check('при согласии эталон создаётся сразу', () => {
    assert.strictEqual(savedConsent.ok, true);
    assert.strictEqual(savedConsent.face_enrolled, true);
    assert.strictEqual(savedConsent.needs_consent, false);
    assert.strictEqual(savedConsent.signed, true);
    assert.strictEqual(enrollCalls, 1);
    assert.deepStrictEqual(
      fs.readFileSync(path.join(TMP, path.basename(savedConsent.photo_url))),
      crop
    );
  });

  const userLinked = { cardUrl: oldUrl, profileUrl: oldUrl, profileLink: 'user' };
  const userLinkedDb = makeDb(userLinked);
  const savedUserLink = await selfPhoto.saveWorkerSelfPhoto(userLinkedDb, { employeeId: 9, buffer: jpeg });
  check('анкета только по user_id тоже получает кроп', () => {
    assert.strictEqual(savedUserLink.ok, true);
    assert.strictEqual(userLinked.profileUrl, savedUserLink.photo_url);
    assert.ok(userLinkedDb.updates.some((u) => /UPDATE worker_profiles[\s\S]*SET photo_url/.test(u.sql) && /OR user_id/.test(u.sql)));
  });

  const found = await photo.findEmployeePhoto(makeDb({
    cardUrl: 'data:image/jpeg;base64,Y2FyZA==',
    profileUrl: 'data:image/jpeg;base64,Y3JvcA==',
  }), 8);
  check('эталон берёт кроп анкеты, а не витрину карточки', () => {
    assert.strictEqual(found.ok, true);
    assert.ok(String(found.origin).startsWith('worker_profiles.photo_url'));
    assert.strictEqual(found.buffer.toString(), 'crop');
  });

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* нет прав */ }

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

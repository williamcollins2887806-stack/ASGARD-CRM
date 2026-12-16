'use strict';

const assert = require('assert');
const { sampleRtp, resetRtpWatch } = require('../../../src/pbx/rtp-watch');

module.exports.id = 'S39';

/**
 * Детектор одностороннего RTP на мок-AMI.
 * Сценарий реального дефекта 25.11 09:10: клиент не шлёт пакеты (rx стоит),
 * оператор говорит (tx растёт) → должно сработать предупреждение и метка в БД.
 */
module.exports.run = async function run() {
  resetRtpWatch();

  let rx = 0;
  let tx = 100;
  const channel = 'PJSIP/mango-trunk-00000038';
  const lid = '1795587013.90';

  const ami = {
    async cliCommand() {
      return [
        `Channel: ${channel}`,
        `   Rx: ${rx} packets`,
        `   Tx: ${tx} packets`,
      ];
    },
    async coreShowChannels() {
      return { List: [{ Channel: channel, Linkedid: lid }] };
    },
  };

  const updates = [];
  const db = {
    async query(sql, params) {
      updates.push({ sql, params });
      return { rows: [] };
    },
  };

  const activeChannels = new Map([[lid, { channel, pbxUid: lid, userId: 3474 }]]);

  // 1-я выборка — только запоминаем (warmup).
  let r = await sampleRtp({ db, ami, activeChannels });
  assert.strictEqual(r.oneWay.length, 0, 'no verdict on first sample');

  // Прошло >warmup: rx не двигается, tx растёт → односторонний.
  tx += 60;
  await new Promise((res) => setTimeout(res, 4200));
  r = await sampleRtp({ db, ami, activeChannels });
  assert.strictEqual(r.oneWay.length, 1, 'one-way detected');
  assert.strictEqual(r.oneWay[0].pbxUid, lid);
  assert.ok(updates.some((u) => /rtp_one_way/.test(u.sql)), 'marked in DB');
  assert.ok(updates.some((u) => (u.params || []).includes(0)), 'rx=0 recorded');

  // Второй проход не должен дублировать предупреждение.
  tx += 60;
  r = await sampleRtp({ db, ami, activeChannels });
  assert.strictEqual(r.oneWay.length, 0, 'warn once per channel');

  // Здоровый звонок: растут оба счётчика — тревоги нет.
  resetRtpWatch();
  const healthy = {
    async cliCommand() {
      return [`Channel: ${channel}`, '   Rx: 300 packets', '   Tx: 310 packets'];
    },
    async coreShowChannels() {
      return { List: [{ Channel: channel, Linkedid: lid }] };
    },
  };
  await sampleRtp({ db, ami: healthy, activeChannels });
  await new Promise((res) => setTimeout(res, 4200));
  const ok = await sampleRtp({ db, ami: healthy, activeChannels });
  assert.strictEqual(ok.oneWay.length, 0, 'healthy call not flagged');

  // Звонка нет в activeChannels — телеметрия его не трогает.
  resetRtpWatch();
  const other = await sampleRtp({ db, ami: healthy, activeChannels: new Map() });
  assert.strictEqual(other.checked, 0);
  resetRtpWatch();
};

'use strict';
/** РџСЂРѕРІРµСЂРєР° РЅРѕСЂРјС‹ РЅР° Р·Р°РјРµРЅСѓ Р°СЂРјР°С‚СѓСЂС‹ Р”РЈ800 (#2181). */
const { Client } = require('pg');
const wn = require('../src/services/work-norms.js');

(async () => {
  const db = new Client({
    host: '127.0.0.1', port: 5433, user: 'asgard', password: '123456789',
    database: 'asgard_crm'
  });
  await db.connect();

  const cases = [
    { label: 'Р”РЈ200 РґСЂРµРЅР°Р¶ (1 РєРѕРјРїР»)', inputs: { joints: 2, diameter_mm: 200 } },
    { label: 'Р”РЈ800 Р·Р°РґРІРёР¶РєР° (1 РєРѕРјРїР»)', inputs: { joints: 2, diameter_mm: 800 } }
  ];
  for (const c of cases) {
    const res = await wn.previewCalc(db, {
      category_code: 'mount',
      method_code: 'flange',
      rate_code: 'flange_joint_shift',
      inputs: c.inputs,
      fouling: 'medium'
    });
    console.log('--- ' + c.label);
    console.log('    РѕС€РёР±РєР°: ' + (res.error || 'РЅРµС‚'));
    console.log('    С‡РµР»В·С‡: ' + (res.man_hours ?? 'РЅРµС‚') + ' | СЃРјРµРЅ: ' + (res.person_shifts ?? 'РЅРµС‚'));
    if (Array.isArray(res.trace)) res.trace.slice(0, 6).forEach((t) => console.log('    ' + t));
  }
  await db.end();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });


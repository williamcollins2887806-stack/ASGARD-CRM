'use strict';
/**
 * Р–РёРІРѕР№ РїСЂРѕРіРѕРЅ Р±СЂРёРіР°РґС‹ РЅР° Р Р•РђР›Р¬РќР«РҐ РґР°РЅРЅС‹С… РїСЂРѕРґР° (2170) С‡РµСЂРµР· HTTP.
 *
 * РџСЂРѕРІРµСЂСЏРµС‚ РЅРµ С„СѓРЅРєС†РёРё, Р° РїРѕРІРµРґРµРЅРёРµ РїСЂРёР»РѕР¶РµРЅРёСЏ: API РѕС‚РґР°С‘С‚/РїСЂРёРЅРёРјР°РµС‚
 * `state.crew`, РїСЂР°РІРєР° СЃРѕСЃС‚Р°РІР° РїРµСЂРµСЃС‡РёС‚С‹РІР°РµС‚ СЃСЂРѕРє, РІРµСЂРґРёРєС‚ В«РЅРµ СѓСЃРїРµРІР°РµРјВ»
 * РІРѕР·РІСЂР°С‰Р°РµС‚СЃСЏ РєР»РёРµРЅС‚Сѓ, СЃС‚Р°РІРєРё РЅРµ РїРѕСЏРІР»СЏСЋС‚СЃСЏ.
 *
 * Р—Р°РїСѓСЃРє: node tests/crew-live-run-2170.js
 * РўСЂРµР±СѓРµС‚: РїСЂРёР»РѕР¶РµРЅРёРµ РЅР° 127.0.0.1:3000 Рё .prod-run/*.json
 */

const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
const BASE = 'http://127.0.0.1:3001';

let checks = 0;
function ok(name, cond, extra) {
  if (cond) {
    console.log('  ok   ' + name + (extra ? ' вЂ” ' + extra : ''));
    checks += 1;
  } else {
    console.error('  FAIL ' + name + (extra ? ' вЂ” ' + extra : ''));
    process.exitCode = 1;
  }
}

async function api(method, url, body, token) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' }
  };
  if (token) opts.headers.Authorization = 'Bearer ' + token;
  if (body) opts.body = JSON.stringify(body);
  const r = await fetch(BASE + url, opts);
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = { raw: text.slice(0, 300) }; }
  return { status: r.status, data };
}

(async () => {
  // в”Ђв”Ђ Р”Р°РЅРЅС‹Рµ РїСЂРѕРґР° в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
  const sessionState = JSON.parse(
    fs.readFileSync(path.join(root, '.prod-run/session_2170_state.json'), 'utf8'));
  const positions = sessionState.positions || [];

  // в”Ђв”Ђ Р›РѕРіРёРЅ в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
  // РџР°СЂРѕР»СЊ Р±РµСЂС‘Рј РёР· РїРµСЂРµРјРµРЅРЅРѕР№ РѕРєСЂСѓР¶РµРЅРёСЏ: РІ СЂРµРїРѕР·РёС‚РѕСЂРёР№ РѕРЅ РЅРµ РїРѕРїР°РґР°РµС‚.
  const login = process.env.ASGARD_LOGIN || 'admin';
  const password = process.env.ASGARD_PASSWORD || '';
  if (!password) {
    console.error('  SKIP  РЅСѓР¶РµРЅ ASGARD_PASSWORD (РїР°СЂРѕР»СЊ РїРѕР»СЊР·РѕРІР°С‚РµР»СЏ РґР»СЏ РїСЂРѕРіРѕРЅР°)');
    console.log('\nSKIP: 0 РїСЂРѕРІРµСЂРѕРє (РЅРµС‚ РїР°СЂРѕР»СЏ)');
    return;
  }
  const auth = await api('POST', '/api/auth/login', { login, password });
  if (auth.status !== 200 || !auth.data.token) {
    console.error('  FAIL  Р»РѕРіРёРЅ: ' + auth.status + ' ' + JSON.stringify(auth.data).slice(0, 200));
    console.log('\nFAIL: Р»РѕРіРёРЅ РЅРµ СѓРґР°Р»СЃСЏ');
    process.exitCode = 1;
    return;
  }
  const token = auth.data.token;
  console.log('  Р»РѕРіРёРЅ: ' + login);

  // в”Ђв”Ђ РЎРѕР·РґР°С‘Рј СЃРµСЃСЃРёСЋ РїРѕРґ СЂРµР°Р»СЊРЅС‹Рµ РїРѕР·РёС†РёРё 2170 в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
  const uid = 'live-crew-' + Date.now().toString(36);
  const create = await api('POST', '/api/tkp-quick/sessions', {
    client_name: 'РџР РћР“РћРќ Р±СЂРёРіР°РґС‹ (2170 РґР°РЅРЅС‹Рµ)',
    tz_text: 'РџСЂРѕРІРµСЂРєР° Р±СЂРёРіР°РґС‹ РЅР° РґР°РЅРЅС‹С… С‚РµРЅРґРµСЂР° 2170'
  }, token);
  ok('СЃРµСЃСЃРёСЏ СЃРѕР·РґР°РЅР°', create.status === 200 || create.status === 201,
    'status ' + create.status);
  const sessionUid = (create.data.session && create.data.session.session_uid) || uid;
  if (!sessionUid) {
    console.error('  FAIL  РЅРµС‚ session_uid: ' + JSON.stringify(create.data).slice(0, 300));
    process.exitCode = 1;
    return;
  }

  // в”Ђв”Ђ РљР»Р°РґС‘Рј Р”Р’ Рё СЃРѕС…СЂР°РЅСЏРµРј РєР°Рє СЌС‚Р°Рї dv в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
  await api('POST', `/api/tkp-quick/sessions/${sessionUid}/stage`, {
    stage: 'dv',
    state: {
      v: 1,
      positions,
      schedule_days: sessionState.schedule_days || 60,
      mtr_suggestions: [],
      gaps: []
    }
  }, token);

  const got = await api('GET', `/api/tkp-quick/sessions/${sessionUid}/stage`, null, token);
  ok('СЌС‚Р°Рї С‡РёС‚Р°РµС‚СЃСЏ', got.status === 200, 'status ' + got.status);
  const st = got.data.state || {};
  ok('Р”Р’ РЅР° РјРµСЃС‚Рµ', Array.isArray(st.positions) && st.positions.length === positions.length,
    'РїРѕР·РёС†РёР№ ' + (st.positions || []).length);

  // в”Ђв”Ђ РџСЂР°РІРєР° Р±СЂРёРіР°РґС‹ С‡РµСЂРµР· С€С‚Р°С‚РЅС‹Р№ endpoint в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
  const patch1 = await api('POST', `/api/tkp-quick/sessions/${sessionUid}/stage/patch`, {
    crew: {
      roles: [
        { role_code: 'worker', count: 6, shifts_per_day: null },
        { role_code: 'master', count: 1 },
        { role_code: 'itr', count: 1 }
      ],
      shifts_per_day: 1,
      shift_hours: 12
    }
  }, token);
  ok('РїСЂР°РІРєР° Р±СЂРёРіР°РґС‹ РїСЂРёРЅСЏС‚Р°', patch1.status === 200,
    'status ' + patch1.status + ' ' + JSON.stringify(patch1.data).slice(0, 150));

  const crew = (patch1.data.state || {}).crew || null;
  ok('Р±СЂРёРіР°РґР° СЃРѕС…СЂР°РЅРµРЅР° РІ СЃРѕСЃС‚РѕСЏРЅРёРё', !!crew && Array.isArray(crew.roles),
    crew ? crew.roles.length + ' СЂРѕР»РµР№' : 'РЅРµС‚ crew');

  if (crew) {
    ok('РРўР  РїСЂРёРЅСѓРґРёС‚РµР»СЊРЅРѕ РЅР° РѕРґРЅСѓ СЃРјРµРЅСѓ', (() => {
      const itr = crew.roles.find((r) => r.role_code === 'itr');
      return itr && Number(itr.shifts_per_day) === 1 && itr.shifts_locked === true;
    })());
    ok('РїСЂР°РІРєР° РїРѕРјРµС‡РµРЅР° РєР°Рє СЂСѓС‡РЅР°СЏ (locked_by_rp)', crew.locked_by_rp === true);
    ok('СЃС‚Р°РІРѕРє РІ СЃРѕСЃС‚Р°РІРµ РЅРµС‚',
      crew.roles.every((r) => r.rate == null && r.price == null));
  }

  const pv1 = patch1.data.crew_preview || null;
  ok('РїСЂРµРІСЊСЋ Р±СЂРёРіР°РґС‹ РІРµСЂРЅСѓР»РѕСЃСЊ РєР»РёРµРЅС‚Сѓ', !!pv1,
    pv1 ? 'direct=' + pv1.headcount_direct + ' days=' + pv1.work_days : 'РЅРµС‚');

  // в”Ђв”Ђ РЎС†РµРЅР°СЂРёР№ В«СѓР±СЂР°Р» СЃР»РµСЃР°СЂСЏВ» в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
  const patch2 = await api('POST', `/api/tkp-quick/sessions/${sessionUid}/stage/patch`, {
    crew: {
      roles: [
        { role_code: 'worker', count: 5, shifts_per_day: null },
        { role_code: 'master', count: 1 },
        { role_code: 'itr', count: 1 }
      ],
      shifts_per_day: 1,
      shift_hours: 12
    }
  }, token);
  const pv2 = patch2.data.crew_preview || null;
  if (pv1 && pv2 && pv1.work_days != null && pv2.work_days != null) {
    ok('СѓР±СЂР°Р»Рё СЃР»РµСЃР°СЂСЏ вЂ” СЃСЂРѕРє РќР• СѓРјРµРЅСЊС€РёР»СЃСЏ', pv2.work_days >= pv1.work_days,
      pv1.work_days + ' в†’ ' + pv2.work_days);
  }
  ok('РїРѕСЃР»Рµ РїСЂР°РІРєРё СЃРѕСЃС‚Р°РІ РёР·РјРµРЅРёР»СЃСЏ', !!pv2 && pv2.headcount_direct === 5,
    pv2 ? 'direct=' + pv2.headcount_direct : 'РЅРµС‚ РїСЂРµРІСЊСЋ');

  // в”Ђв”Ђ РЎС†РµРЅР°СЂРёР№ В«РґРІРµ СЃРјРµРЅС‹В» в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
  const patch3 = await api('POST', `/api/tkp-quick/sessions/${sessionUid}/stage/patch`, {
    crew: {
      roles: [
        { role_code: 'worker', count: 5, shifts_per_day: 2 },
        { role_code: 'master', count: 1 },
        { role_code: 'itr', count: 1 }
      ],
      shifts_per_day: 2,
      shift_hours: 12
    }
  }, token);
  const pv3 = patch3.data.crew_preview || null;
  if (pv2 && pv3 && pv2.work_days != null && pv3.work_days != null) {
    ok('РґРІРµ СЃРјРµРЅС‹ СЃРѕРєСЂР°С‚РёР»Рё СЃСЂРѕРє', pv3.work_days < pv2.work_days,
      pv2.work_days + ' в†’ ' + pv3.work_days);
  }
  ok('СЃРјРµРЅ РІ СЃРѕСЃС‚РѕСЏРЅРёРё 2', ((patch3.data.state || {}).crew || {}).shifts_per_day === 2);

  // в”Ђв”Ђ РЎР±СЂРѕСЃ Рє СЂР°СЃС‡С‘С‚Сѓ в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
  const patch4 = await api('POST', `/api/tkp-quick/sessions/${sessionUid}/stage/patch`, {
    crew: { reset: true }
  }, token);
  ok('СЃР±СЂРѕСЃ СЃРЅРёРјР°РµС‚ Р·Р°РјРѕРє', patch4.status === 200
    && !((patch4.data.state || {}).crew), 'СЃС‚Р°С‚СѓСЃ ' + patch4.status);

  // в”Ђв”Ђ РЈР±РѕСЂРєР°: СѓРґР°Р»СЏРµРј С‚РµСЃС‚РѕРІСѓСЋ СЃРµСЃСЃРёСЋ в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
  await api('DELETE', `/api/tkp-quick/sessions/${sessionUid}`, null, token);

  console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' РїСЂРѕРІРµСЂРѕРє');
})().catch((e) => {
  console.error('  FAIL  РёСЃРєР»СЋС‡РµРЅРёРµ: ' + e.message);
  console.log('\nFAIL: РїСЂРѕРіРѕРЅ РїСЂРµСЂРІР°РЅ');
  process.exitCode = 1;
});

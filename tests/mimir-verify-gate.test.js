'use strict';
/**
 * D-580 (WP2-2.6): verify-гейт вынесен в mimir-verify-gate.js, применяется в
 * /message и /confirm; текст до гейта буферизуется; нарация не смешивается с
 * финальным ответом.
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';

const fs = require('fs');
const path = require('path');
let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log('  PASS  ' + n + (e ? ' — ' + e : '')); } else { fail++; console.log('  FAIL  ' + n + ' — ' + (e || '')); } };

const vg = require('../src/services/mimir-verify-gate');

console.log('=== 1. decideAfterTurn ===');
{
  // write → «Готово» → нудж → verify
  const d = vg.decideAfterTurn({ wroteInTurn: 'patch_positions', verifiedAfterWrite: false, verifyNudgeSent: false, now: 100, deadline: 1000, taskLevel: 'L1' });
  ok('write без проверки → continue/nudge verify', d.action === 'continue' && d.nudge === 'verify' && /verify_card_write/.test(d.message));
  const d2 = vg.decideAfterTurn({ wroteInTurn: 'patch_positions', verifiedAfterWrite: false, verifyNudgeSent: true, now: 100, deadline: 1000, taskLevel: 'L1' });
  ok('повторный нудж не бесконечен → pass', d2.action === 'pass', JSON.stringify(d2));
  const d3 = vg.decideAfterTurn({ wroteInTurn: 'patch_positions', verifiedAfterWrite: true, verifyNudgeSent: false, now: 100, deadline: 1000, taskLevel: 'L1' });
  ok('write + проверка → pass', d3.action === 'pass');
  const d4 = vg.decideAfterTurn({ wroteInTurn: null, verifiedAfterWrite: false, verifyNudgeSent: false, now: 100, deadline: 1000, taskLevel: 'L3', l3Finished: false, l3FinishNudged: false });
  ok('L3 без research_finish → continue/nudge l3', d4.action === 'continue' && d4.nudge === 'l3' && /research_finish/.test(d4.message));
  const d5 = vg.decideAfterTurn({ wroteInTurn: null, verifiedAfterWrite: false, verifyNudgeSent: false, now: 2000, deadline: 1000, taskLevel: 'L3', l3Finished: false, l3FinishNudged: false });
  ok('дедлайн истёк → pass (не нудим)', d5.action === 'pass');
  const d6 = vg.decideAfterTurn({ wroteInTurn: null, taskLevel: 'L3', l3Finished: true, l3FinishNudged: true });
  ok('L3 закрыт → pass', d6.action === 'pass');
}

console.log('\n=== 2. confirmNeedsVerify ===');
{
  ok('«Готово, записано» без проверки → true', vg.confirmNeedsVerify('Готово, позиция обновлена', false) === true);
  ok('с проверкой → false', vg.confirmNeedsVerify('Готово, позиция обновлена', true) === false);
  ok('обычный вопрос без «готово» → false', vg.confirmNeedsVerify('Что ещё посмотреть?', false) === false);
  ok('crm_call/close_analysis — self-verified', vg.isSelfVerified('crm_call') && vg.isSelfVerified('close_analysis'));
  ok('verify_card_write/get_work — verify read', vg.isVerifyRead('verify_card_write') && vg.isVerifyRead('get_work'));
}

console.log('\n=== 3. Интеграция в код ===');
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/routes/mimir_chat_api.js'), 'utf8');
  ok('/message использует decideAfterTurn', /verifyGate\.decideAfterTurn\(/.test(src));
  ok('нудж-сообщения больше не дублируются inline (verify)', !/Перед ответом РП ты выполнил изменение/.test(src.split('const verifyGate')[1] || ''));
  ok('буферизация pendingFinal до гейта', /let pendingFinal = ''/.test(src) && /pendingFinal = String\(iterText \|\| ''\)/.test(src));
  ok('delta/full пишется только после гейта (pendingFinal)', /if \(pendingFinal\) \{[\s\S]{0,200}full \+= pendingFinal;[\s\S]{0,100}send\(\{ type: 'delta', text: pendingFinal \}\)/.test(src));
  ok('нарация с tool_calls уходит в say, не в full/delta', /send\(\{ type: 'say', text: narr/.test(src));
  ok('/confirm использует confirmNeedsVerify', /vg\.confirmNeedsVerify\(/.test(src));
  ok('TurnBudget: totalToolCalls/totalResultChars/hard deadline', /TOTAL_TOOL_CALLS_CAP/.test(src) && /TOTAL_RESULT_CHARS_CAP/.test(src) && /turnHardDeadline/.test(src));
  ok('TurnBudget: лимит продлений MAX_DEADLINE_EXTENSIONS', /MAX_DEADLINE_EXTENSIONS/.test(src) && /deadlineExtensions < MAX_DEADLINE_EXTENSIONS/.test(src));
  ok('TurnBudget: стоп необязательных инструментов', /ESSENTIAL_TOOLS\.has\(name\)/.test(src) && /blocked: 'turn_budget'/.test(src));
  ok('TOOL_RESULT_TOKENS снижен до 30000', /MIMIR_TOOL_RESULT_TOKENS \|\| '30000'/.test(src));
  const tools = fs.readFileSync(path.join(__dirname, '..', 'src/services/mimir-agent-tools.js'), 'utf8');
  ok('read_file/readLocatedFile/readCatalog clamp limit до MAX_DOC_OUT',
    (tools.match(/Math\.min\(MAX_DOC_OUT, Number\(a(?: && a)?\.limit\)/g) || []).length >= 3);
}

console.log('\n=== 4. Нарация+финал: сценарий ===');
{
  // Симуляция: iter1 text+tool_calls → say; iter2 финал → full только финал.
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/routes/mimir_chat_api.js'), 'utf8');
  ok('iterText обнуляется после обработки итерации', /iterText = '';/.test(src));
  ok('iterator narration не попадает в full (нет full += внутри ветки calls)', !/if \(calls && calls\.length\) \{[\s\S]{0,400}full \+=/.test(src));
}

console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
if (fail) process.exitCode = 1;

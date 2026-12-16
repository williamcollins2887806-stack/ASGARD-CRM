'use strict';
/**
 * Этап 3: три низких инструмента (`refine_file`, `reset_stage`, `delete_session`).
 *
 * Главное, что проверяем: необратимые операции честно говорят, что потеряно,
 * и `delete_session` не удаляет строку физически (на неё ссылаются документы).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const CASES = [];
const check = (name, fn) => CASES.push({ name, fn });

const ROOT = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'src/services/mimir-agent-tools.js'), 'utf8');
const reg = fs.readFileSync(path.join(ROOT, 'src/services/mimir-tools-registry.js'), 'utf8');

const TOOLS = ['refine_file', 'reset_stage', 'delete_session'];

for (const t of TOOLS) {
  check('R: ' + t + ' объявлен и реализован', () => {
    assert.ok(new RegExp("name: '" + t + "'").test(src), t + ' нет в DEFS');
    assert.ok(new RegExp('async ' + t + '\\(').test(src), t + ' нет в HANDLERS');
    assert.ok(new RegExp("name: '" + t + "'").test(reg), t + ' нет в реестре');
  });
  check('W: ' + t + ' требует подтверждения', () => {
    const i = src.indexOf('const WRITE_TOOLS = new Set([');
    const body = src.slice(i, i + 4000);
    assert.ok(new RegExp("'" + t + "'").test(body), t + ' НЕ в WRITE_TOOLS');
  });
  check('I: ' + t + ' в IMPLEMENTED_WRITE_TOOLS', () => {
    const i = src.indexOf('const IMPLEMENTED_WRITE_TOOLS');
    const body = src.slice(i, i + 4000);
    assert.ok(new RegExp("'" + t + "'").test(body), t + ' нет в IMPLEMENTED');
  });
}

// ── refine_file ─────────────────────────────────────────────────────────
check('F1 refine_file: нужен текст или файлы', () => {
  const i = src.indexOf('async refine_file');
  const body = src.slice(i, i + 2000);
  assert.ok(/нужен текст уточнения/.test(body), 'можно вызвать без данных');
});

check('F2 refine_file дописывает в tz_text, а не перезаписывает', () => {
  const i = src.indexOf('async refine_file');
  const body = src.slice(i, i + 3000);
  assert.ok(/tz_text = COALESCE\(NULLIF\(tz_text/.test(body),
    'текст ТЗ перезаписывается — прежние данные потеряются');
});

check('F3 refine_file честно говорит про пересборку', () => {
  const i = src.indexOf('async refine_file');
  const body = src.slice(i, i + 4500);
  assert.ok(/run_analysis/.test(body), 'не сказано, как пересобрать');
  assert.ok(/могут измениться/.test(body),
    'не предупреждает, что ручные правки могут потеряться');
});

check('F4 refine_file ведёт историю уточнений', () => {
  const i = src.indexOf('async refine_file');
  const body = src.slice(i, i + 4500);
  assert.ok(/state\.refinements/.test(body), 'история уточнений не пишется');
});

// ── reset_stage ─────────────────────────────────────────────────────────
check('S1 reset_stage проверяет имя этапа', () => {
  const i = src.indexOf('async reset_stage');
  const body = src.slice(i, i + 2500);
  assert.ok(/isStage\(to\)/.test(body), 'этап не валидируется');
  assert.ok(/неизвестный этап/.test(body), 'нет внятного отказа');
});

check('S2 reset_stage фиксирует, что БУДЕТ потеряно', () => {
  const i = src.indexOf('async reset_stage');
  const body = src.slice(i, i + 3500);
  assert.ok(/positions:/.test(body) && /gaps:/.test(body),
    'не считает, сколько позиций и пробелов исчезнет');
  assert.ok(/Отменить это нельзя/.test(body), 'не предупреждает о необратимости');
});

check('S3 reset_stage чистит состояние и растит версию', () => {
  const i = src.indexOf('async reset_stage');
  const body = src.slice(i, i + 4000);
  assert.ok(/stage_state = '\{"v":1\}'::jsonb/.test(body), 'состояние не очищается');
  assert.ok(/stage_version = stage_version \+ 1/.test(body), 'версия не растёт');
});

// ── delete_session ──────────────────────────────────────────────────────
check('D1 delete_session НЕ удаляет строку физически', () => {
  const i = src.indexOf('async delete_session');
  const body = src.slice(i, i + 2500);
  assert.ok(/status='abandoned'/.test(body), 'статус не ставится');
  assert.ok(!/DELETE FROM tkp_quick_sessions/.test(body),
    'строка удаляется физически — сломаются ссылки документов');
});

check('D2 delete_session проверяет владельца', () => {
  const i = src.indexOf('async delete_session');
  const body = src.slice(i, i + 3500);
  // Колонка владельца в tkp_quick_sessions — `author_id`. С `created_by`
  // запрос падал целиком, и инструмент не закрывал ничего (найдено живой
  // проверкой схемы 23.11.2026).
  assert.ok(/author_id = \$2/.test(body), 'не проверяется владелец (author_id)');
  assert.ok(!/created_by = \$2/.test(body), 'используется несуществующая колонка created_by');
  assert.ok(/создана другим сотрудником/.test(body), 'нет внятного отказа');
});

check('D3 delete_session объясняет, что данные сохранены', () => {
  const i = src.indexOf('async delete_session');
  const body = src.slice(i, i + 3000);
  assert.ok(/Данные сохранены/.test(body), 'РП не знает, что данные остались');
});

(async () => {
  let pass = 0;
  let fail = 0;
  for (const c of CASES) {
    try {
      await c.fn();
      pass += 1;
      console.log('PASS', c.name);
    } catch (e) {
      fail += 1;
      console.log('FAIL', c.name, '-', e.message);
    }
  }
  console.log('\nитог (низкие): ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exitCode = fail ? 1 : 0;
})();

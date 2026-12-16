/**
 * Негативный контроль детектора mojibake.
 *
 * Детектор, который всегда говорит «OK», бесполезен. Тест подкладывает
 * файлы, испорченные тремя способами, и требует, чтобы каждый был найден.
 * Затем возвращает каталог в исходное состояние.
 *
 *   node tools/test_oil_mojibake.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PROBE_DIR = path.join(ROOT, 'public', 'game', 'oil-asgard', '_mojibake_probe');

const SOURCE = '// Проверка детектора: заказ нефти, вышка, ярл.\n';

/** UTF-8 байты, прочитанные как cp866 (классическая «╨Ч╨░╨║╨░╨╖»). */
function toCp866(text) {
  const bytes = Buffer.from(text, 'utf8');
  const decoder = new TextDecoder('ibm866');
  return decoder.decode(bytes);
}

/** UTF-8 байты, прочитанные как windows-1251 («Р—Р°РєР°Р·»). */
function toCp1251(text) {
  const bytes = Buffer.from(text, 'utf8');
  const decoder = new TextDecoder('windows-1251');
  return decoder.decode(bytes);
}

let fail = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail += 1;
};

function runCheck() {
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'oil_mojibake_check.js')], {
      encoding: 'utf8',
    });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status || 1, out: `${e.stdout || ''}${e.stderr || ''}` };
  }
}

fs.mkdirSync(PROBE_DIR, { recursive: true });

try {
  // ── базовая линия: чистый каталог проходит ────────────────────────────────
  let r = runCheck();
  check('чистый каталог проходит', r.code === 0, r.out.trim().split('\n').slice(-1)[0]);

  // ── cp866 ─────────────────────────────────────────────────────────────────
  const f1 = path.join(PROBE_DIR, 'probe-cp866.js');
  fs.writeFileSync(f1, toCp866(SOURCE), 'utf8');
  r = runCheck();
  check('cp866-порча найдена', r.code === 1 && /probe-cp866/.test(r.out),
    (r.out.match(/FAIL.*probe-cp866.*/) || ['нет строки FAIL'])[0]);

  // ── cp1251 ────────────────────────────────────────────────────────────────
  const f2 = path.join(PROBE_DIR, 'probe-cp1251.js');
  fs.writeFileSync(f2, toCp1251(SOURCE), 'utf8');
  r = runCheck();
  check('cp1251-порча найдена', r.code === 1 && /probe-cp1251/.test(r.out),
    (r.out.match(/FAIL.*probe-cp1251.*/) || ['нет строки FAIL'])[0]);

  // ── смешанный файл: половина побита, половина нет ─────────────────────────
  const f3 = path.join(PROBE_DIR, 'probe-mixed.js');
  fs.writeFileSync(f3, `${toCp1251(SOURCE)}\n${SOURCE}`, 'utf8');
  r = runCheck();
  check('смешанная порча найдена', r.code === 1 && /probe-mixed/.test(r.out),
    (r.out.match(/FAIL.*probe-mixed.*/) || ['нет строки FAIL'])[0]);

  // ── U+FFFD ────────────────────────────────────────────────────────────────
  const f4 = path.join(PROBE_DIR, 'probe-fffd.js');
  fs.writeFileSync(f4, '// \u0417\u0430\u043a\u0430\u0437 \uFFFD\n', 'utf8');
  r = runCheck();
  check('U+FFFD найден', r.code === 1 && /probe-fffd/.test(r.out),
    (r.out.match(/FAIL.*probe-fffd.*/) || ['нет строки FAIL'])[0]);

  // ── ЛОКАЛЬНАЯ порча: одна побитая строка в большом чистом файле ───────────
  // Именно этот случай был пропущен: доля по всему файлу 0.005, а дефект
  // реальный (подписи ступеней в econ.js).
  const f6 = path.join(PROBE_DIR, 'probe-oneline.js');
  const clean = Array.from({ length: 40 }, (_, i) => `// Строка ${i}: нормальный русский текст без дефектов.`).join('\n');
  fs.writeFileSync(f6, `${clean}\n  '${toCp1251('Деревянная вышка')}',\n${clean}\n`, 'utf8');
  r = runCheck();
  check('одна побитая строка в большом файле найдена', r.code === 1 && /probe-oneline/.test(r.out),
    (r.out.match(/FAIL.*probe-oneline.*/) || ['нет строки FAIL'])[0]);
  fs.rmSync(f6, { force: true });

  // ── нормальный русский текст НЕ считается порчей ──────────────────────────
  fs.rmSync(f4, { force: true });
  fs.rmSync(f3, { force: true });
  fs.rmSync(f2, { force: true });
  fs.rmSync(f1, { force: true });
  const f5 = path.join(PROBE_DIR, 'probe-clean.js');
  fs.writeFileSync(f5, '// Роскошный романс: Работа, Россия, Рюрик, Степан, Светлана.\n', 'utf8');
  r = runCheck();
  check('живой русский текст не даёт ложного срабатывания', r.code === 0,
    r.out.trim().split('\n').slice(-1)[0]);
  fs.rmSync(f5, { force: true });
} finally {
  fs.rmSync(PROBE_DIR, { recursive: true, force: true });
}

console.log(fail === 0 ? '\nMOJIBAKE DETECTOR OK' : `\nMOJIBAKE DETECTOR FAIL: ${fail}`);
process.exit(fail === 0 ? 0 : 1);

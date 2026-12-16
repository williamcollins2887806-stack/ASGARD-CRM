'use strict';
/**
 * Регрессия: PDF-генераторы обязаны возвращать Buffer, а не Uint8Array.
 *
 * Дефект 23.11.2026: puppeteer 24.37.2 в `page.pdf()` отдаёт Uint8Array.
 * `reply.send` это переживает, поэтому баг не видели в браузере — но
 * nodemailer во вложениях Uint8Array не принимает как content: письмо уходило
 * БЕЗ PDF, и получатель видел только текст письма. Проверено на проде:
 * Buffer.isBuffer(buf) = false при первых байтах «%PDF-».
 *
 * Тест статический: ищет места `page.pdf(` и требует приведения к Buffer
 * рядом (в пределах 20 строк). Так ловим НОВЫЕ генераторы, которые забудут.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const CASES = [];
const check = (name, fn) => CASES.push({ name, fn });

const ROOT = path.resolve(__dirname, '..');

/** Собрать список js-файлов рекурсивно. */
function walk(dir, out) {
  let list = [];
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const d of list) {
    if (d.name === 'node_modules' || d.name.startsWith('.')) continue;
    const p = path.join(dir, d.name);
    if (d.isDirectory()) { walk(p, out); continue; }
    if (/\.js$/.test(d.name)) out.push(p);
  }
  return out;
}

/** Найти все `page.pdf(` и проверить приведение в окне N строк. */
function scanPdfSites(windowLines) {
  const files = walk(path.join(ROOT, 'src'), []);
  const problems = [];
  for (const f of files) {
    let src = '';
    try { src = fs.readFileSync(f, 'utf8'); } catch (_) { continue; }
    if (src.indexOf('page.pdf(') < 0) continue;
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].indexOf('page.pdf(') < 0) continue;
      const from = Math.max(0, i - 6);
      const to = Math.min(lines.length - 1, i + windowLines);
      const window = lines.slice(from, to + 1).join('\n');
      if (!/Buffer\.from\s*\(|Buffer\.isBuffer/.test(window)) {
        problems.push(path.relative(ROOT, f) + ':' + (i + 1) + ' — нет Buffer.from рядом с page.pdf(');
      }
    }
  }
  return problems;
}

check('P1 все генераторы PDF приводят результат к Buffer', () => {
  const problems = scanPdfSites(20);
  assert.deepStrictEqual(problems, [],
    'Uint8Array без приведения к Buffer — письма уйдут без вложения:\n  '
    + problems.join('\n  '));
});

check('P2 известные генераторы покрыты проверкой (не пустой список)', () => {
  // Защита от «проверка ничего не нашла, потому что сломалась». Эти файлы
  // обязаны содержать page.pdf( — если нет, значит изменили имена/структуру
  // и тест перестал что-либо проверять.
  const known = [
    'src/services/pdf-generator.js',
    'src/services/letter/pdf-letter.js',
    'src/services/obs-letter.js',
    'src/services/tkp-full-kp.js'
  ];
  for (const k of known) {
    const abs = path.join(ROOT, k);
    assert.ok(fs.existsSync(abs), 'файл исчез: ' + k);
    const src = fs.readFileSync(abs, 'utf8');
    assert.ok(src.indexOf('page.pdf(') >= 0, k + ': page.pdf( больше не найден — проверка ослепла');
    assert.ok(/Buffer\.isBuffer|Buffer\.from/.test(src),
      k + ': нет приведения к Buffer');
  }
});

check('P3 приведение идемпотентно: Buffer остаётся собой', () => {
  // Правильная формула `Buffer.isBuffer(b) ? b : Buffer.from(b)` не должна
  // копировать буфер зря и не должна ломать уже-буфер.
  const b = Buffer.from('%PDF-1.4 test', 'latin1');
  const out = Buffer.isBuffer(b) ? b : Buffer.from(b);
  assert.strictEqual(out, b, 'Buffer пересоздан без нужды');
  assert.strictEqual(out.slice(0, 5).toString('latin1'), '%PDF-');

  // И Uint8Array превращается в Buffer с теми же байтами.
  const u8 = new Uint8Array([37, 80, 68, 70, 45]); // %PDF-
  const conv = Buffer.isBuffer(u8) ? u8 : Buffer.from(u8);
  assert.ok(Buffer.isBuffer(conv), 'Uint8Array не стал Buffer');
  assert.strictEqual(conv.toString('latin1'), '%PDF-');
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
  console.log('\nитог (PDF-тип): ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exitCode = fail ? 1 : 0;
})();

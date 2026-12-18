#!/usr/bin/env node
'use strict';
/**
 * Кросс-платформенный аналог scripts/bump-version.sh (PowerShell/Windows-friendly).
 *
 * Атомарно поднимает SHELL_VERSION в трёх местах:
 *   - public/sw.js       → const SHELL_VERSION
 *   - public/index.html  → window.ASGARD_SHELL_VERSION
 *   - public/index.html  → ВСЕ <script>/<link> ?v=
 *
 * Использование:
 *   node tools/bump_shell_version.js            # auto patch (20.28.32 → 20.28.33)
 *   node tools/bump_shell_version.js 20.29.0    # точная версия
 *   node tools/bump_shell_version.js --check    # только проверить согласованность
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SW = path.join(ROOT, 'public', 'sw.js');
const HTML = path.join(ROOT, 'public', 'index.html');
const H_SW = path.join(ROOT, 'public', 'h', 'sw.js');
const H_HTML = path.join(ROOT, 'public', 'h', 'index.html');
// Тинг-страницы подключают /assets/* БЕЗ версии → браузер/ТВ держал CSS/JS
// 30 дней (immutable) и показывал «как раньше» при уже новом HTML.
// Поэтому ?v= в них обязан подниматься тем же bump.
const TING_PAGES = [
  path.join(ROOT, 'public', 'ting', 'index.html'),
  path.join(ROOT, 'public', 'ting-tv', 'index.html')
];

function readVersion(file, re) {
  const m = re.exec(fs.readFileSync(file, 'utf8'));
  return m ? m[1] : null;
}

const SW_RE = /SHELL_VERSION = '([0-9.]+)'/;
const HTML_RE = /ASGARD_SHELL_VERSION = '([0-9.]+)'/;

function snapshot() {
  const html = fs.readFileSync(HTML, 'utf8');
  const hHtml = fs.readFileSync(H_HTML, 'utf8');
  const ting = TING_PAGES.map((p) => fs.readFileSync(p, 'utf8'));
  return {
    sw: readVersion(SW, SW_RE),
    html: readVersion(HTML, HTML_RE),
    hSw: readVersion(H_SW, SW_RE),
    qv: [...new Set(html.match(/\?v=[0-9.]+/g) || [])].sort(),
    hQv: [...new Set(hHtml.match(/\?v=[0-9.]+/g) || [])].sort(),
    // Тинг: должен быть РОВНО один вариант ?v= и он должен совпадать с shell.
    tingQv: ting.map((t) => [...new Set(t.match(/\?v=[0-9.]+/g) || [])].sort())
  };
}

function checkQuiet() {
  const s = snapshot();
  const hHtml = fs.readFileSync(H_HTML, 'utf8');
  // Нерезолвленный плейсхолдер нельзя выкатывать: на клиенте получится
  // `/h/sw.js?v=__SHELL_VERSION__` (литерал). bump подставляет номер.
  const unresolved = /__SHELL_VERSION__/.test(hHtml);
  // Сторож версии PWA (`var VER` в inline-скрипте /h/index.html) обязан
  // совпадать с SHELL_VERSION. Раньше он считался «чужим хардкодом» и валил
  // проверку, хотя это легитимное место версии. Теперь — явная проверка.
  const guardMatch = /var VER = '([^']*)'/.exec(hHtml);
  const guard = guardMatch ? guardMatch[1] : null;
  const guardOk = guard === s.sw;
  // Любой ДРУГОЙ литерал версии в /h/index.html — рассогласование.
  // Раньше рега SW оставалась на старом хардкоде, а --check был зелёным (fail-open).
  // Важно: номера версий в КОММЕНТАРИЯХ (описание инцидентов в шапке) —
  // не хардкод. Ищем только в исполняемом HTML/JS, комментарии вырезаем,
  // иначе проверка падает на собственном описании дефекта (06.11.2026).
  const hNoComments = hHtml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  const hVersions = [...new Set((hNoComments.match(/\d+\.\d+\.\d+/g) || []))]
    .filter((v) => v !== s.sw);
  const tingOk = s.tingQv.every(
    (qv) => qv.length === 1 && qv[0] === `?v=${s.sw}`
  );
  const ok = s.sw && s.sw === s.html
    && s.qv.length === 1 && s.qv[0] === `?v=${s.sw}`
    && s.hSw === s.sw
    && s.hQv.length === 1 && s.hQv[0] === `?v=${s.sw}`
    && tingOk
    && !unresolved
    && guardOk
    && hVersions.length === 0;
  return { ok: !!ok, unresolved, guard, guardOk, hVersions, tingOk, ...s };
}

function main() {
  const arg = process.argv[2] || '';
  if (arg === '--check') {
    const s = checkQuiet();
    if (!s.ok) {
      const extra = s.unresolved ? ' + есть нерезолвленный __SHELL_VERSION__ в /h/index.html' : '';
      const extra2 = (s.hVersions && s.hVersions.length) ? ` + чужой хардкод версии в /h/index.html: ${s.hVersions.join(',')}` : '';
      const extra3 = (!s.guardOk) ? ` + сторож /h/ (var VER) = ${s.guard === null ? 'НЕ НАЙДЕН' : `'${s.guard}'`}, ожидалось '${s.sw}'` : '';
      const extra4 = (!s.tingOk) ? ` + Тинг-страницы: ожидался один ?v=${s.sw}, получено ${JSON.stringify(s.tingQv)}` : '';
      console.error(`FAIL: версии рассогласованы — sw=${s.sw} html=${s.html} h/sw=${s.hSw} qv=${s.qv.join(',')} h/qv=${s.hQv.join(',')}${extra}${extra2}${extra3}${extra4}`);
      process.exit(1);
    }
    console.log(`OK: оболочка согласована на ${s.sw}`);
    return;
  }

  const cur = readVersion(SW, SW_RE);
  if (!cur) {
    console.error('ERROR: не читается SHELL_VERSION из public/sw.js');
    process.exit(1);
  }
  let next = arg;
  if (!next) {
    const v = cur.split('.').map((x) => parseInt(x, 10));
    next = `${v[0]}.${v[1]}.${v[2] + 1}`;
  }
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(next)) {
    console.error(`ERROR: версия должна быть X.Y.Z, получено "${next}"`);
    process.exit(1);
  }

  console.log(`[bump] ${cur}  →  ${next}`);

  fs.writeFileSync(SW, fs.readFileSync(SW, 'utf8').replace(/SHELL_VERSION = '[0-9.]+'/g, `SHELL_VERSION = '${next}'`), 'utf8');
  const html = fs.readFileSync(HTML, 'utf8')
    .replace(/ASGARD_SHELL_VERSION = '[0-9.]+'/g, `ASGARD_SHELL_VERSION = '${next}'`)
    .replace(/\?v=[0-9.]+/g, `?v=${next}`);
  fs.writeFileSync(HTML, html, 'utf8');

  // /h/ (Хугинн PWA): свой SW и версия в ?v= — иначе телефон месяцами держит
  // старый huginn_dock.js (assets отдаются с immutable, max-age=30д).
  const hSw = fs.readFileSync(H_SW, 'utf8').replace(/SHELL_VERSION = '[0-9.]+'/g, `SHELL_VERSION = '${next}'`);
  fs.writeFileSync(H_SW, hSw, 'utf8');
  const hHtml = fs.readFileSync(H_HTML, 'utf8')
    .replace(/__SHELL_VERSION__/g, next)
    // Сторож версии PWA (`var VER` в inline-скрипте): обновляем ЛЮБОЙ номер
    // и плейсхолдер. Раньше bump его не видел — сторож отставал на версию,
    // /api/version (новый) ≠ VER (старый) → бесконечный location.replace
    // у пользователя, а --check падал на «чужом хардкоде». Паттерн принимает
    // оба состояния, поэтому повторные bump работают.
    .replace(/var VER = '([0-9.]+|__VER_FOR_GUARD__)'/g, `var VER = '${next}'`)
    .replace(/\?v=[0-9.]+/g, `?v=${next}`);
  fs.writeFileSync(H_HTML, hHtml, 'utf8');

  // Тинг: собственные страницы со своими ?v= (см. TING_PAGES).
  TING_PAGES.forEach((p) => {
    const cur = fs.readFileSync(p, 'utf8');
    fs.writeFileSync(p, cur.replace(/\?v=[0-9.]+/g, `?v=${next}`), 'utf8');
  });

  const s = checkQuiet();
  console.log(`[bump] sw.js SHELL_VERSION: ${s.sw}`);
  console.log(`[bump] index.html ASGARD_SHELL_VERSION: ${s.html}`);
  console.log(`[bump] index.html ?v=: ${s.qv.join(',')}`);
  console.log(`[bump] h/sw.js SHELL_VERSION: ${s.hSw}`);
  console.log(`[bump] h/index.html ?v=: ${s.hQv.join(',')}`);
  console.log(`[bump] ting ?v=: ${s.tingQv.map((q) => q.join(',')).join(' | ')}`);
  if (!s.ok) {
    console.error('ERROR: не всё обновилось!');
    process.exit(1);
  }
  // ASGARD OIL: ?v= модулей и копия /m/game/ должны совпасть с оболочкой,
  // иначе телефон держит старый index.html (Google Fonts → «Промысел не загрузился»).
  try {
    const r = spawnSync('python', ['tools/sync_oil_version.py'], {
      cwd: ROOT, encoding: 'utf8', shell: false,
    });
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    if (r.status !== 0) {
      console.error('ERROR: sync_oil_version.py failed');
      process.exit(r.status || 1);
    }
  } catch (err) {
    console.error('ERROR: не удалось запустить sync_oil_version.py:', err.message);
    process.exit(1);
  }
  console.log(`[bump] OK — все места согласованы на ${next}`);
}

main();

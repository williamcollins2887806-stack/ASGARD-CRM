/**
 * Подбор tierCostGrow под обе цели плана сразу:
 *   - режимы "активный" и "обычный": все ступени 6 к 29-32 дню;
 *   - пять локаций подряд: 170-190 дней.
 *
 * Файл econ.js правится и ОБЯЗАТЕЛЬНО возвращается в исходное состояние
 * в finally: иначе тестовое значение останется в коде (так уже было).
 *
 *   node tools/oil_tune_tiergrow.js 4.52 4.54 4.56
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ECON = path.join(ROOT, 'public', 'game', 'oil-asgard', 'js', 'core', 'econ.js');
const SIM = path.join(ROOT, 'tests', 'game-oil', 'econ.sim.mjs');

const original = fs.readFileSync(ECON, 'utf8');
const grows = process.argv.slice(2).map(Number).filter((n) => Number.isFinite(n));
const CANDIDATES = grows.length ? grows : [4.35, 4.45, 4.5, 4.55, 4.6, 4.75];

/**
 * Достаёт из вывода симуляции дни по режимам и сумму дней по локациям.
 * Индексы фиксированные: строки идут в порядке modes из econ.sim.mjs.
 */
function parse(out) {
  const lines = out.split(/\r?\n/);
  const tierDays = [];
  for (const line of lines) {
    const m = /\|\s*\S+ ступени 6:\s*(\d+)/.exec(line);
    const header = /^(активный|обычный|редкий)/.test(line);
    if (header && line.includes('ступени 6')) {
      const t = /ступени 6:\s*(д)?(\d+)/.exec(line);
      tierDays.push(t ? Number(t[2]) : null);
    }
  }
  const total = /(\d+) дней \(/.exec(out);
  return { tierDays, total: total ? Number(total[1]) : null };
}

function runWith(grow) {
  const patched = original.replace(/tierCostGrow: [\d.]+,/, `tierCostGrow: ${grow},`);
  fs.writeFileSync(ECON, patched, 'utf8');
  let out = '';
  try {
    out = execFileSync(process.execPath, [SIM], { encoding: 'utf8' });
  } catch (e) {
    out = `${e.stdout || ''}${e.stderr || ''}`;
  }
  return parse(out);
}

try {
  const rows = [];
  for (const grow of CANDIDATES) {
    const r = runWith(grow);
    rows.push({ grow, ...r });
    console.log(`grow=${grow}  tier6=[${r.tierDays.join(', ')}]  total=${r.total}`);
  }

  const good = rows.filter((r) => {
    const [active, normal] = r.tierDays;
    return active >= 29 && active <= 32 && normal >= 29 && normal <= 32
      && r.total >= 170 && r.total <= 190;
  });
  console.log(good.length
    ? `\nOK candidates: ${good.map((r) => r.grow).join(', ')}`
    : '\nNo single value satisfies both targets');
} finally {
  fs.writeFileSync(ECON, original, 'utf8');
  console.log('econ.js restored');
}

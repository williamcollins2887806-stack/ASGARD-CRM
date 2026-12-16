/**
 * Сводный гейт ASGARD OIL: все проверки одним прогоном.
 *
 *   node tools/oil_gate.js            — без кадров (быстро)
 *   node tools/oil_gate.js --shots    — плюс кадры экранов (нужен dev server)
 *
 * Гейт зелёный только если ВСЕ пункты прошли. Молчаливый «ок» не считается:
 * каждый пункт печатает PASS/FAIL и возвращает код выхода.
 */
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const STEPS = [
  { name: 'симуляция темпа по дням', cmd: ['node', 'tests/game-oil/econ.sim.mjs'] },
  { name: 'резервуар и офлайн', cmd: ['node', 'tests/game-oil/offline.mjs'] },
  { name: 'бак не переливается, тап единообразен', cmd: ['node', 'tests/game-oil/capacity.mjs'] },
  { name: 'раскладка поля', cmd: ['node', 'tests/game-oil/layout.mjs'] },
  { name: 'обменник и лимиты', cmd: ['node', 'tests/game-oil/exchange.js'] },
  { name: 'авторизация: CRM-токен и Field-токен', cmd: ['node', 'tests/game-oil/auth.js'] },
  { name: 'пуш о полных хранилищах', cmd: ['node', 'tests/game-oil/push.js'] },
  { name: 'серверная и клиентская экономика совпадают', cmd: ['node', 'tools/oil_econ_parity.js'] },
  { name: 'роуты и защита от подмены цены', cmd: ['node', 'tests/game-oil/routes-register.js'] },
  { name: 'миграция V532 на клоне БД', cmd: ['node', 'tools/oil_migrate_check.js'] },
  { name: 'инварианты БД (транзакции, CHECK, рейтинг)', cmd: ['node', 'tests/game-oil/server-sql.js'] },
  { name: 'снимок прогресса в БД и рейтинге', cmd: ['node', 'tests/game-oil/snapshot-db.js'] },
  { name: 'защита снимка от подделки (реальный роут)', cmd: ['node', 'tests/game-oil/snapshot-guard.js'] },
  { name: 'мохибейк в оболочке игры', cmd: ['node', 'tools/oil_mojibake_check.js'] },
  { name: 'подписи интерфейса дословно', cmd: ['node', 'tools/oil_labels_check.js'] },
  { name: 'детектор мохибейка ловит порчу', cmd: ['node', 'tools/test_oil_mojibake.js'] },
  { name: 'клиент отправляет снимок, не теряя прогресс', cmd: ['node', 'tools/oil_client_sync_check.js'] },
];

function run(step) {
  const [bin, ...args] = step.cmd;
  const res = spawnSync(bin, args, { cwd: ROOT, encoding: 'utf8', shell: false });
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  const fails = out.split(/\r?\n/).filter((l) => l.startsWith('FAIL'));
  return { ok: res.status === 0, out, fails };
}

function main() {
  const withShots = process.argv.includes('--shots');
  const steps = [...STEPS];
  if (withShots) {
    steps.push({ name: 'кадры экранов 390x844 и 360x640', cmd: ['node', 'tools/oil_shots_screens.js'] });
  }

  let bad = 0;
  console.log(`Гейт ASGARD OIL: ${steps.length} проверок\n`);
  for (const step of steps) {
    const r = run(step);
    if (r.ok) {
      console.log(`PASS  ${step.name}`);
    } else {
      bad += 1;
      console.log(`FAIL  ${step.name}`);
      for (const f of r.fails.slice(0, 6)) console.log(`        ${f}`);
      if (!r.fails.length) console.log(`        ${r.out.split(/\r?\n/).slice(-3).join(' | ')}`);
    }
  }

  console.log(bad === 0
    ? `\nГЕЙТ ЗЕЛЁНЫЙ: ${steps.length}/${steps.length}`
    : `\nГЕЙТ КРАСНЫЙ: ${bad} из ${steps.length} провалено`);
  process.exit(bad === 0 ? 0 : 1);
}

main();

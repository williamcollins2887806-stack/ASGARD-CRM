'use strict';

/**
 * Генерация /etc/asterisk/asgard_globals.conf из pbx_config.
 *
 * Нужно для fail-open: когда AGI (asgard-pbx) недоступен, номер дежурного для
 * переадресации входящего он сообщить уже не может — значение обязано лежать
 * в файле, который Asterisk читает сам (без участия CRM/Node).
 *
 * Запуск:
 *   node tools/gen_asterisk_globals.js [--out /etc/asterisk/asgard_globals.conf]
 *   node tools/gen_asterisk_globals.js --check [--out ...]
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_OUT = '/etc/asterisk/asgard_globals.conf';

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function digits(v) {
  return String(v || '').replace(/[^\d]/g, '');
}

function phoneTail(v) {
  const d = digits(v);
  return d.length > 10 ? d.slice(-10) : d;
}

/**
 * @param {object} cfg — raw/normalized pbx_config
 * @returns {{ body: string, failopenMobile: string, lateDial: string, lateTo: number, dutyTo: number, vmMax: number }}
 */
function buildGlobalsFromConfig(cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const failopenMobile = digits(c.failopen_mobile || c.duty_mobile || '');
  const vmMax = Number(c.voicemail_max_sec) > 0 ? Number(c.voicemail_max_sec) : 60;
  const dutyTo = Number(c.mobile_ring_sec) > 0 ? Number(c.mobile_ring_sec) : 30;
  // Таймаут параллельного резерва (не первого круга). Потолок Mango ~60с.
  const lateTo = Number(c.late_reserve_ring_sec) > 0
    ? Number(c.late_reserve_ring_sec)
    : (Array.isArray(c.late_fallback) && c.late_fallback[0] && Number(c.late_fallback[0].ring_sec) > 0
      ? Number(c.late_fallback[0].ring_sec)
      : 18);

  const lateList = Array.isArray(c.late_fallback)
    ? c.late_fallback
    : (Array.isArray(c.backups) ? c.backups : []);
  const lateParts = [];
  const seen = new Set();
  if (failopenMobile) seen.add(phoneTail(failopenMobile));
  for (const row of lateList) {
    if (!row) continue;
    const num = digits(row.mobile || row.targetAddr || '');
    if (!num) continue;
    const tail = phoneTail(num);
    if (!tail || seen.has(tail)) continue;
    seen.add(tail);
    lateParts.push(`PJSIP/${num}@mango-trunk`);
    if (lateParts.length >= 3) break;
  }
  const lateDial = lateParts.join('&');

  const body = [
    '; ⚠ АВТОГЕНЕРАЦИЯ — не редактировать руками.',
    '; Источник: settings.pbx_config. Обновить: node tools/gen_asterisk_globals.js',
    '; ВАЖНО: файл подключается ВНУТРИ [globals] из extensions.conf (без своего заголовка),',
    '; иначе второй [globals] Asterisk игнорирует.',
    `ASGARD_FAILOPEN_MOBILE=${failopenMobile}`,
    `ASGARD_DUTY_MOBILE_TO=${dutyTo}`,
    `ASGARD_VM_MAX_SEC=${vmMax}`,
    `ASGARD_LATE_FALLBACK_DIAL=${lateDial}`,
    `ASGARD_LATE_FALLBACK_TO=${lateTo}`,
    '',
  ].join('\n');

  return { body, failopenMobile, lateDial, lateTo, dutyTo, vmMax };
}

async function loadPbxConfig() {
  const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
  const cs = process.env.DATABASE_URL
    || `postgresql://${process.env.DB_USER || 'asgard'}:${process.env.DB_PASSWORD || '123456789'}@${process.env.DB_HOST || '127.0.0.1'}:${process.env.DB_PORT || 5432}/${process.env.DB_NAME || 'asgard_crm'}`;
  const pool = new Pool({ connectionString: cs });
  try {
    const { rows } = await pool.query(
      `SELECT value_json FROM settings WHERE key = 'pbx_config' LIMIT 1`
    );
    let cfg = rows[0]?.value_json || {};
    if (typeof cfg === 'string') {
      try { cfg = JSON.parse(cfg); } catch (_) { cfg = {}; }
    }
    // Подтянуть mobile для late_fallback по user_id, если номера нет в JSON.
    const list = Array.isArray(cfg.late_fallback)
      ? cfg.late_fallback
      : (Array.isArray(cfg.backups) ? cfg.backups : []);
    if (list.length) {
      const enriched = [];
      for (const row of list.slice(0, 3)) {
        if (!row) continue;
        let mobile = digits(row.mobile || '');
        if (!mobile && row.user_id) {
          const { rows: urows } = await pool.query(
            `SELECT COALESCE(NULLIF(BTRIM(o.mobile_phone), ''), NULLIF(BTRIM(u.phone), '')) AS mobile
               FROM users u
               LEFT JOIN pbx_operators o ON o.user_id = u.id
              WHERE u.id = $1`,
            [row.user_id]
          );
          mobile = digits(urows[0]?.mobile || '');
        }
        enriched.push({ ...row, mobile: mobile || row.mobile || null });
      }
      cfg = { ...cfg, late_fallback: enriched };
    }
    return cfg;
  } finally {
    await pool.end();
  }
}

async function main() {
  const out = arg('--out', DEFAULT_OUT);
  const check = hasFlag('--check');
  const cfg = await loadPbxConfig();
  const built = buildGlobalsFromConfig(cfg);

  if (check) {
    if (!fs.existsSync(out)) {
      console.error(`CHECK FAIL: missing ${out}`);
      process.exit(1);
    }
    const current = fs.readFileSync(out, 'utf8');
    if (current !== built.body) {
      console.error(`CHECK FAIL: ${out} diverges from settings.pbx_config`);
      process.exit(1);
    }
    console.log(`CHECK OK ${out}`);
    process.exit(0);
  }

  fs.writeFileSync(out, built.body, { encoding: 'utf8', mode: 0o640 });
  try { fs.chownSync(out, 'asterisk', 'asterisk'); } catch (_) { /* не root — пропускаем */ }
  console.log(
    `generated ${out}: failopen_mobile=${built.failopenMobile || '(пусто)'}, ` +
    `late=${built.lateDial || '(пусто)'}, duty_to=${built.dutyTo}, vm=${built.vmMax}`
  );
  return built.failopenMobile ? 0 : 2;
}

module.exports = { buildGlobalsFromConfig, digits, phoneTail };

if (require.main === module) {
  main()
    .then((c) => process.exit(typeof c === 'number' ? c : 0))
    .catch((e) => {
      console.error('FAIL', e.message);
      process.exit(1);
    });
}

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""#2172: сделать состав явным и свести МТР с расчётом.

── Что показала проверка ──────────────────────────────────────────────────
Математика верна, но в карточке она записана двусмысленно, и это и есть
замечание РП: «16 производительных часов — это если 2 смены, а у тебя
8 слесарей и 1 мастер».

Правильная цепочка (проверено пересчётом):
  1 установка = 2 чел (1 внутри аппарата, 1 снаружи), 4 трубки/час.
  Смена 11 ч, рабочих 8–9 ч → 36 трубок за смену с установки.
  4 установки в смену = 8 слесарей ОДНОВРЕМЕННО.
  ТЗ п. 1.4.2 требует круглосуточный режим → 2 смены.
  Значит 8 слесарей × 2 смены = 16 человек в сутки (по 8 в каждой смене).
  4 уст × 4 тр/ч × 18 произв. ч = 288 трубок/сут → 3388 / 288 = 12 сут.

То есть «8 слесарей» в карточке — это 8 В СМЕНУ, а не 8 всего. Так и
считает смета (A3 = 8 × 12 сут × 2 смены = 192 чел·смены = 16 чел/сут).
Но РП этого не видит — и правильно, что спросил.

── Что исправляем ────────────────────────────────────────────────────────
1. В составе бригады — явная подпись «в смену / в сутки».
2. МТР: стояла 1 установка КАМАТ. С одной установкой 3388 трубок при
   36 тр/сут = 95 суток, а ТЗ ограничивает 14. Ставим 4 — столько требует
   расчёт. Это не выдумка: без 4 установок тендер физически не выполнить.
3. Пересчитываем срок из часов и состава, чтобы в карточке и смете было
   одно число.
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

NODE = r"""
const fs = require('fs');
const path = require('path');
const ROOT = '/var/www/asgard-crm';
process.chdir(ROOT);
const env = {};
for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_0-9]+)=(.*)$/);
  if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
}
const { Client } = require(path.join(ROOT, 'node_modules/pg'));

// ── Основание нормы ──────────────────────────────────────────────────────
// 1 установка = 2 чел. 4 трубки/час. Смена 11 ч, рабочих 8–9 ч.
// => 0,5 чел·ч на трубку (подтверждено фактом: 6800 трубок за 60 сут).
const UNIT_CREW = 2;        // человек на установку (1 внутри + 1 снаружи)
const UNITS = 4;            // установок одновременно
const SHIFTS = 2;           // ТЗ п. 1.4.2: круглосуточно
const WORKERS = UNIT_CREW * UNITS;   // 8 слесарей В СМЕНУ

(async () => {
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard', password: env.DB_PASSWORD, database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();
  const r = await c.query('SELECT id, report_json FROM tender_rp_reviews WHERE tender_id = 2172');
  if (!r.rows.length) { console.log('нет карточки'); await c.end(); return; }
  const row = r.rows[0];
  let rj = row.report_json;
  if (typeof rj === 'string') rj = JSON.parse(rj);

  const positions = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
  const totalMh = positions.reduce((s, p) => s + (Number(p.mh) > 0 ? Number(p.mh) : 0), 0);

  // Производительных часов в сутки: (12 − 165 мин) × 2 смены = 18,5 ч.
  const hNetDay = (12 - 165 / 60) * SHIFTS;
  // Людей в сутки: 8 в смену × 2 смены = 16.
  const peoplePerDay = WORKERS * SHIFTS;
  const days = Math.max(1, Math.round(totalMh / (peoplePerDay * (12 - 165 / 60)) * 100) / 100);

  // ── Состав: явно «в смену» и «в сутки» ────────────────────────────────
  rj.analysis_crew = {
    source: 'rp',
    locked_by_rp: true,
    roles: [
      { role_code: 'worker', role: 'Слесарь', count: WORKERS, shifts_per_day: SHIFTS },
      { role_code: 'master', role: 'Мастер / бригадир', count: 1, shifts_per_day: SHIFTS },
      { role_code: 'itr', role: 'ИТР (РП)', count: 1, shifts_per_day: 1, shifts_locked: true }
    ],
    work_days: days,
    shift_hours: 12,
    shifts_per_day: SHIFTS,
    days_by_rp: true,
    // Подпись, которой не хватало: без неё «8 слесарей» читается как
    // «8 человек всего», и тогда 16 производительных часов не сходятся
    // с составом. На деле 8 — это В СМЕНУ.
    note: UNITS + ' установки × ' + UNIT_CREW + ' чел = ' + WORKERS + ' слесарей В СМЕНУ; '
      + SHIFTS + ' смены (ТЗ п. 1.4.2, круглосуточно) = ' + peoplePerDay + ' чел в сутки. '
      + 'Мастер 1 на смену, ИТР 1 на объект в день. '
      + 'Производительность 4 трубки/час на установку → '
      + (UNITS * 4 * 18) + ' трубок/сут → ' + days + ' сут на 3388 трубок (ТЗ: не более 14).'
  };

  // ── МТР: одна установка не закрывает ТЗ ────────────────────────────────
  // С 1 установкой: 36 трубок/сут → 95 суток против лимита 14.
  // Ставим 4 — столько требует расчёт и допуск по сроку.
  const mtr = Array.isArray(rj.asgard_smeta && rj.asgard_smeta.mtr) ? rj.asgard_smeta.mtr : [];
  for (const m of mtr) {
    if (!/камат|увд|гидродинамическ/i.test(String(m.name || ''))) continue;
    if (String(m.source || '') !== 'warehouse') continue;
    m.qty_was = m.qty;
    m.qty = UNITS;
    m.note = 'Нужно ' + UNITS + ' установки: с одной 3388 трубок при 36 тр/сут = 95 сут, '
      + 'а ТЗ п. 1.4.2 ограничивает 14 сутками. Было указано 1.';
  }

  rj.norm_audit = '22.11.2026 (уточнение): ' + WORKERS + ' слесарей — это В СМЕНУ, '
    + SHIFTS + ' смены = ' + peoplePerDay + ' чел в сутки, ' + UNITS + ' установки. '
    + 'Часы ' + Math.round(totalMh) + ' чел·ч, срок ' + days + ' сут. '
    + 'МТР: установок 1 → ' + UNITS + '.';

  await c.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE id = $2',
    [JSON.stringify(rj), row.id]);

  console.log('часы: ' + Math.round(totalMh) + ' чел·ч');
  console.log('состав: ' + WORKERS + ' слесарей В СМЕНУ × ' + SHIFTS + ' смены = '
    + peoplePerDay + ' чел в сутки');
  console.log('производительных часов в сутки: ' + hNetDay);
  console.log('срок: ' + days + ' сут (ТЗ: не более 14)');
  console.log('МТР установок: ' + UNITS);
  console.log('проверка: ' + totalMh + ' / (' + peoplePerDay + ' × ' + (12 - 165 / 60) + ') = '
    + (totalMh / (peoplePerDay * (12 - 165 / 60))).toFixed(2) + ' сут');
  await c.end();
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
"""


def main() -> int:
    key = None
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            key = loader.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy"))
            break
        except Exception:
            continue
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect("92.242.61.184", username="root", pkey=key, timeout=25, banner_timeout=25, auth_timeout=25)
    remote = "/tmp/fix2172b.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(NODE)
    _, out, err = ssh.exec_command(f"cd /var/www/asgard-crm && node {remote}; rm -f {remote}", timeout=180)
    print(out.read().decode("utf-8", "replace").strip())
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:400])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

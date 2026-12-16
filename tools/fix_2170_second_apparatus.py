#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Разбор: 2170 — два РАЗНЫХ аппарата (303А и 303Б), я ошибочно счёл их дублем.

Тендер 2170 называется «Чистка теплообменников поз. 303 А, Б». В ведомости
две позиции: «303А (северная сторона, 20 шт)» и «303Б (северная сторона,
20 шт)» — это ДВА аппарата, а не дубль одной работы. 22.11.2026 я обнулил
вторую позицию как дубль — это ошибка: объём работы занижен вдвое
(294 чел·ч вместо 588), и автоподбор бригады поставил 1 рабочего вместо 2-4.

Скрипт возвращает часы второй позиции и пересчитывает бригаду по норме.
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

// ГЭСН 13-06-007-01: 21,94 чел·ч на 100 м² абразивоструйной очистки.
const MH_PER_100M2 = 21.94;

(async () => {
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard', password: env.DB_PASSWORD, database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();
  const r = await c.query('SELECT id, report_json FROM tender_rp_reviews WHERE tender_id = 2170');
  if (!r.rows.length) { console.log('нет карточки'); await c.end(); return; }
  const row = r.rows[0];
  let rj = row.report_json;
  if (typeof rj === 'string') rj = JSON.parse(rj);

  const positions = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
  let restored = 0;
  for (const p of positions) {
    // Только позиции ОЧИСТКИ аппарата 303Б в м². Прежний фильтр по «303Б»
    // задевал и «Уборка... 303А и 303Б» — там 303Б тоже есть, и уборке
    // вместо 32 чел·ч записывалось 7. Два условия: это очистка И единица м².
    const nm = String(p.name || '');
    const isBlast = /песко|дробеструйн/i.test(nm);
    const unitM2 = /м2|м²/i.test(String(p.unit || ''));
    if (!isBlast || !unitM2) continue;
    if (!/303\s*Б/i.test(nm)) continue;
    const vol = Number(p.volume) || 0;
    const hours = Math.round(vol / 100 * MH_PER_100M2);
    p.mh_was = p.mh;
    p.mh = hours;
    delete p.duplicate_of;
    p.norm_code = 'blast_mh_100m2';
    p.norm_source = 'ГЭСН 13-06-007-01 · 21,94 чел·ч/100 м² (ФСНБ-2022)';
    p.norm_basis = 'gesn';
    p.labor_mode = 'norm';
    p.norm_note = 'Аппарат 303Б — ВТОРОЙ теплообменник, не дубль 303А. '
      + '22.11.2026 ошибочно обнулён как повтор: объём занижался вдвое. '
      + 'Тендер называется «Чистка теплообменников поз. 303 А, Б».';
    restored += 1;
  }
  // Уборка купершлака — ручные часы, нормой не считается. Прежние прогоны
  // (и мой ошибочный фильтр, и конвейер) записали ей blast_mh_100m2 и
  // пересчитали 32 чел·ч → 7. Возвращаем ручной режим и исходные 32.
  for (const p of positions) {
    if (!/уборк/i.test(String(p.name || ''))) continue;
    p.mh = 32;
    p.labor_mode = 'hours';
    p.is_labor_input = true;
    delete p.norm_code;
    delete p.norm_source;
    delete p.norm_basis;
    p.norm_note = 'Ручные часы: уборка отработанного купершлака и мусора. '
      + 'Норма абразивоструйной очистки (ГЭСН 13-06-007-01) сюда не применима — '
      + 'она уже включает уборку отработанного абразива в составе работ.';
  }

  const totalMh = positions.reduce((s, p) => s + (Number(p.mh) > 0 ? Number(p.mh) : 0), 0);

  // ── Бригада по составу нормы ────────────────────────────────────────────
  // ГЭСН 13-06-007-01 выведен для звена из 4 рабочих (1, 2, 3 и 4 разряда:
  // 0,84 + 5,38 + 7,86 + 7,86 = 21,94 чел·ч). Абразивоструй в одиночку не
  // делают: нужен оператор и подсобные на шланги и абразив. Ставим 4 —
  // столько, сколько в самой норме.
  const shifts = 2;
  const hNetDay = (12 - 165 / 60) * shifts;      // 18,5 производительных ч/сут
  const workers = 4;
  const days = Math.max(1, Math.round(totalMh / (workers * hNetDay) * 100) / 100);

  rj.analysis_crew = {
    source: 'rp',
    locked_by_rp: true,
    roles: [
      { role_code: 'worker', role: 'Слесарь', count: workers, shifts_per_day: shifts },
      { role_code: 'master', role: 'Мастер / бригадир', count: 1, shifts_per_day: shifts },
      { role_code: 'itr', role: 'ИТР (РП)', count: 1, shifts_per_day: 1, shifts_locked: true }
    ],
    work_days: days,
    shift_hours: 12,
    shifts_per_day: shifts,
    days_by_rp: true,
    note: 'Песко-дробеструйная очистка: звено 4 чел по составу ГЭСН 13-06-007-01 '
      + '(рабочие 1, 2, 3 и 4 разряда). Два аппарата — 303А и 303Б.'
  };

  rj.norm_audit = '22.11.2026: восстановлена позиция 303Б — это ВТОРОЙ аппарат, '
    + 'а не дубль 303А. Часы ' + Math.round(totalMh) + ' чел·ч, звено 4 чел, '
    + days + ' сут.';

  await c.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE id = $2',
    [JSON.stringify(rj), row.id]);

  console.log('восстановлено позиций: ' + restored);
  console.log('итого часов: ' + Math.round(totalMh));
  console.log('бригада: ' + workers + ' слесарей × ' + shifts + ' смен, срок ' + days + ' сут');
  for (const p of positions) {
    console.log('  ' + String(p.name).slice(0, 62) + ' | ' + p.volume + ' ' + p.unit + ' | mh=' + p.mh);
  }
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
    remote = "/tmp/fix2170.js"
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

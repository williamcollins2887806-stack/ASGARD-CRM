#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Пересчёт #2172 по магнетиту (норма 30 мин/трубку) и запись факта.

Почему меняем: в ТЗ прямо написано, что налёт — магнетит Fe3O4 (п. 1.4.3).
Протокол испытаний КАО «Азот» от 14.09.2023: Fe 96,7 %, отложения
нерастворимы в воде, щелочах и большинстве кислот. Чистка только
механическая, выработка падает в разы.

Было: 263 чел·ч (tubes_min_per_tube, 7 мин/трубку по Ø38) — занижено.
Стало: 3388 труб × 30 мин = 1694 чел·ч (норма tubes_min_per_tube_magnetite,
подтверждена фактом: 4 ТО × 1700 трубок за 60 сут).

Бригада: 4 установки × 2 человека (1 внутри аппарата, 1 снаружи) = 8
исполнителей, 1 мастер, 1 ИТР. Срок из ТЗ — не более 14 суток (круглосуточно).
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

// Норма магнетита: 30 мин/трубку = 0,5 чел·ч/трубку.
const MIN_PER_TUBE = 30;
const LENGTH_REF_M = 4;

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
  let changed = 0;
  for (const p of positions) {
    if (!/промывк|трубок/i.test(String(p.name || ''))) continue;
    if (String(p.labor_mode) !== 'norm') continue;
    const tubes = Number(p.volume) || 0;
    const len = Number(p.tube_length_mm) > 0 ? Number(p.tube_length_mm) / 1000 : null;
    const lenFactor = len && len > 0 ? len / LENGTH_REF_M : 1;
    const minPer = MIN_PER_TUBE * lenFactor;
    const hours = Math.round(tubes * minPer / 60);

    p.mh_was = p.mh;
    p.mh = hours;
    p.norm_code = 'tubes_min_per_tube_magnetite';
    p.norm_source = 'Магнетит Fe3O4 · ' + Math.round(minPer * 10) / 10 + ' мин/трубку' +
      ' (база 30 мин при L=4 м, поправка по длине ' + (len ? len + ' м' : 'не задана') + ')';
    p.norm_basis = 'field';
    p.days_was = p.days;
    // 4 установки × 2 чел = 8 исполнителей; 16 произв. часов × 4 уст.
    p.crew_size = 8;
    p.crew_days = Math.max(1, Math.ceil(hours / (8 * 16)));
    p.days = p.crew_days;
    p.labor_mode = 'norm';
    p.norm_note = 'В ТЗ п. 1.4.3 прямо указано: налёт — магнетит Fe3O4. Протокол испытаний ' +
      'от 14.09.2023: Fe 96,7 %, нерастворим в воде, щелочах, H3PO4/H2SO4/HNO3. Только механическая ' +
      'чистка. Норма подтверждена фактом: 4 ТО × 1700 трубок за 60 сут = 0,5 чел·ч/трубку. ' +
      'Было 263 чел·ч по норме обычных отложений (7 мин/трубку) — занижение в 4,3 раза.';
    changed += 1;
  }

  // Бригада по ТЗ: 4 установки, каждая 2 человека (внутри + снаружи).
  // Мастер 1 на смену, ИТР 1 на объект в день. 24/7 => 2 смены.
  rj.analysis_crew = {
    source: 'rp',
    locked_by_rp: true,
    roles: [
      { role_code: 'worker', role: 'Слесарь', count: 8, shifts_per_day: 2 },
      { role_code: 'master', role: 'Мастер / бригадир', count: 1, shifts_per_day: 2 },
      { role_code: 'itr', role: 'ИТР (РП)', count: 1, shifts_per_day: 1, shifts_locked: true }
    ],
    work_days: positions.reduce((m, p) => Math.max(m, Number(p.days) || 0), 0) || null,
    shift_hours: 12,
    shifts_per_day: 2,
    days_by_rp: true,
    note: 'ТЗ п. 1.4.2: круглосуточный режим. 4 установки × 2 чел (1 внутри аппарата, 1 снаружи) = 8 слесарей, 1 мастер, 1 ИТР.'
  };

  rj.norm_audit = '22.11.2026: пересчёт по магнетиту. ТЗ п. 1.4.3 (Fe3O4) + протокол от 14.09.2023 ' +
    '(Fe 96,7 %, нерастворим). Норма 30 мин/трубку вместо 7. Часы выросли в 4,3 раза.';

  await c.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE id = $2',
    [JSON.stringify(rj), row.id]);
  console.log('позиций пересчитано: ' + changed);
  for (const p of positions) {
    if (/промывк|трубок/i.test(String(p.name || ''))) {
      console.log('  ' + p.volume + ' труб: было ' + p.mh_was + ' чел·ч / ' + p.days_was +
        ' сут → стало ' + p.mh + ' чел·ч / ' + p.days + ' сут');
    }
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
    remote = "/tmp/recalc2172.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(NODE)
    _, out, err = ssh.exec_command(f"cd /var/www/asgard-crm && node {remote}; rm -f {remote}", timeout=180)
    print(out.read().decode("utf-8", "replace").strip())
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:500])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Синхронизировать tech_json со сметой для всех 8 тендеров.

── Почему это нужно для всех, а не только для 2181 ──────────────────────
`readPlan` (rp-tech-plan-ui.js) читает состав, МТР и срок сначала из
`report_json.tech_json`, а смету — вторым приоритетом. `tech_json` — это
план, собранный на анализе; после пересчёта норм и состава он устаревает.
Карточка показывает старые часы и старый МТР, хотя в смете уже правильные.

Скрипт делает одно: переносит в `tech_json` актуальные crew / mtr / schedule
из `asgard_smeta`, чтобы карточка и просчёт не спорили.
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

const IDS = __IDS__;

(async () => {
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard', password: env.DB_PASSWORD, database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();

  for (const tid of IDS) {
    const r = await c.query('SELECT id, report_json FROM tender_rp_reviews WHERE tender_id = $1', [tid]);
    if (!r.rows.length) { console.log('#' + tid + ': нет карточки'); continue; }
    const row = r.rows[0];
    let rj = row.report_json;
    if (typeof rj === 'string') rj = JSON.parse(rj);
    const est = rj.asgard_smeta || {};
    if (!est.rows) { console.log('#' + tid + ': сметы нет'); continue; }

    const tj = (rj.tech_json && typeof rj.tech_json === 'object') ? rj.tech_json : {};
    const beforeCrew = Array.isArray(tj.crew) ? tj.crew.reduce((s, x) => s + (Number(x.count) || 0), 0) : 0;
    const beforeMtr = Array.isArray(tj.mtr) ? tj.mtr.length : 0;

    if (Array.isArray(est.crew) && est.crew.length) {
      tj.crew = est.crew.map((x) => ({
        role: x.role, role_code: x.role_code, count: x.count,
        shifts_per_day: x.shifts_per_day, shifts_locked: x.shifts_locked
      }));
    }
    if (Array.isArray(est.mtr)) {
      tj.mtr = est.mtr.map((m) => ({
        name: m.name, qty: m.qty, unit: m.unit, source: m.source,
        kind: m.kind, is_equipment: m.is_equipment, price: m.price,
        price_note: m.price_note || null, note: m.note || '', purpose: m.purpose || ''
      }));
    }
    if (est.params) {
      tj.schedule = Object.assign({}, tj.schedule || {}, {
        work_days: est.params.work_days,
        shift_hours: est.params.shift_hours,
        shifts_per_day: est.params.shifts_per_day
      });
    }
    tj.man_hours_total = (est.totals && est.totals.man_hours != null) ? est.totals.man_hours : tj.man_hours_total;
    tj.updated_at = new Date().toISOString();
    tj.synced_from = 'asgard_smeta';
    rj.tech_json = tj;

    await c.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE id = $2',
      [JSON.stringify(rj), row.id]);

    const afterCrew = tj.crew ? tj.crew.reduce((s, x) => s + (Number(x.count) || 0), 0) : 0;
    console.log('#' + tid + ': состав ' + beforeCrew + '→' + afterCrew
      + ', МТР ' + beforeMtr + '→' + (tj.mtr ? tj.mtr.length : 0)
      + ', ч/см ' + tj.man_hours_total + ', срок ' + (tj.schedule && tj.schedule.work_days));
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
    ids = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]
    script = NODE.replace("__IDS__", str(ids))
    remote = "/tmp/sync_all.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(script)
    _, out, err = ssh.exec_command(f"cd /var/www/asgard-crm && node {remote}; rm -f {remote}", timeout=240)
    print(out.read().decode("utf-8", "replace").strip())
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:500])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

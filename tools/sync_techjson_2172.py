#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""#2172: синхронизировать tech_json.mtr со сметой.

── Почему модалка показывала «Закупка | 1 компл»

`readPlan` (rp-tech-plan-ui.js) читает МТР сначала из `report_json.tech_json`,
и только если там пусто — из `asgard_smeta.mtr`. `tech_json` — это план,
собранный на анализе, и в нём осталась старая запись: КАМАТ как `purchase`,
1 комплект, цена 0. Поэтому правка сметы (4 компл, warehouse) в модалке
не появлялась, хотя в `asgard_smeta.mtr` она уже была.

Синхронизируем: техплан берёт МТР и состав из сметы. Так карточка и
просчёт показывают одно и то же.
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

  const est = rj.asgard_smeta || {};
  const smetaMtr = Array.isArray(est.mtr) ? est.mtr : [];
  const tj = (rj.tech_json && typeof rj.tech_json === 'object') ? rj.tech_json : {};

  const before = JSON.stringify(Array.isArray(tj.mtr) ? tj.mtr : []);
  tj.mtr = smetaMtr.map((m) => ({
    name: m.name,
    qty: m.qty,
    unit: m.unit,
    source: m.source,
    kind: m.kind,
    is_equipment: m.is_equipment,
    price: m.price,
    price_note: m.price_note || null,
    note: m.note || '',
    purpose: m.purpose || ''
  }));
  // Состав и срок тоже берём из сметы: иначе карточка живёт своей жизнью.
  if (Array.isArray(est.crew) && est.crew.length) {
    tj.crew = est.crew.map((c2) => ({
      role: c2.role, role_code: c2.role_code, count: c2.count,
      shifts_per_day: c2.shifts_per_day, shifts_locked: c2.shifts_locked
    }));
  }
  if (est.params && est.params.work_days) {
    tj.schedule = Object.assign({}, tj.schedule || {}, {
      work_days: est.params.work_days,
      shift_hours: est.params.shift_hours,
      shifts_per_day: est.params.shifts_per_day
    });
  }
  tj.updated_at = new Date().toISOString();
  tj.synced_from = 'asgard_smeta';
  rj.tech_json = tj;

  await c.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE id = $2',
    [JSON.stringify(rj), row.id]);

  console.log('tech_json.mtr обновлён, было ' + (JSON.parse(before).length) + ' строк');
  for (const m of tj.mtr) console.log('  ' + m.name + ' | ' + m.qty + ' ' + m.unit + ' | ' + m.source);
  console.log('crew: ' + tj.crew.length + ' ролей, срок ' + (tj.schedule && tj.schedule.work_days) + ' сут');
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
    remote = "/tmp/synctj.js"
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

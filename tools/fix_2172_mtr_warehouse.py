#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""#2172: МТР в смете — 4 установки, склад, а не «закупка за 0».

── Что нашлось (проверено в браузере 22.11.2026) ─────────────────────────
В модалке просчёта строка «Установка УВД «КАМАТ» с комплектом насадок»
показывалась как:
    Закупка | 1 компл | цена 0 | доля 100 %
То есть оборудование, которое у нас ЕСТЬ, шло в раздел закупки (G) с ценой
ноль — то есть бесплатно, и при этом не попадало в амортизацию (B4),
потому что B4 считает только `source = warehouse`.

Причина: я записал 4 установки в `asgard_smeta.mtr`, но у этой строки
источник был `purchase` — значит мой же скрипт fix_2172 искал
`source === 'warehouse'` и не нашёл, а `qty` остался 1.

Исправляем: источник → warehouse (наше оборудование), qty → 4.
Тогда:
  • строка уходит из G (закупка) — мы его не покупаем;
  • попадает в F (перечень, справочно);
  • B4 считает амортизацию 4 установок × срок на объекте.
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

const UNITS = 4;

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
  const mtr = Array.isArray(est.mtr) ? est.mtr : [];
  let changed = 0;
  for (const m of mtr) {
    if (!/камат|увд|гидродинамическ/i.test(String(m.name || ''))) continue;
    // Своё оборудование: не закупка, а склад → амортизация в B4.
    m.source = 'warehouse';
    m.kind = 'equipment';
    m.is_equipment = true;
    m.qty = UNITS;
    m.price = 0;                 // закупки нет, износ считает B4
    m.price_source = null;
    delete m.sharePct;           // доля закупки к складу не применяется
    m.note = 'Наше оборудование, ' + UNITS + ' установки. Не закупка: износ идёт '
      + 'в B4 «Оборудование (амортизация)». С одной установкой 3388 трубок '
      + 'при 36 тр/сут = 95 сут против лимита ТЗ 14 сут.';
    changed += 1;
  }
  // Синхронизируем и перечень строк сметы: прежняя строка G «закупка за 0»
  // должна исчезнуть — иначе в ТКП уйдёт бесплатное оборудование.
  const rows = Array.isArray(est.rows) ? est.rows : [];
  const cleaned = rows.filter((x) => !(String(x.section) === 'G'
    && /камат|увд|гидродинамическ/i.test(String(x.name || ''))));
  const removed = rows.length - cleaned.length;
  est.rows = cleaned;
  rj.asgard_smeta = est;

  await c.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE id = $2',
    [JSON.stringify(rj), row.id]);
  console.log('МТР переведено на склад: ' + changed + ', строк закупки убрано: ' + removed);
  for (const m of mtr) {
    if (/камат|увд/i.test(String(m.name || ''))) {
      console.log('  ' + m.name + ' | ' + m.qty + ' ' + m.unit + ' | ' + m.source);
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
    remote = "/tmp/fix2172c.js"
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

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Дописывает params.site_category/rate_worker в существующую смету 8 тендеров.

Зачем: пересчёт создал `asgard_smeta` без `params` (движок сохранил только
rows/crew/mtr/meta). Просчёт читает ставки и категорию из `params`, поэтому
подпись «Категория объекта» не появлялась, хотя суммы уже верные.

Скрипт не пересчитывает смету — только фиксирует параметры, по которым она
посчитана, чтобы это было видно и проверяемо.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]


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

    node = r"""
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
const CAT_RU = {
  ground: 'Земля, обычные условия',
  ground_hard: 'Земля, тяжёлые условия',
  mlsp: 'МЛСП — морская платформа',
  warehouse: 'Склад / цех'
};

(async () => {
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard', password: env.DB_PASSWORD, database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();
  const out = [];
  for (const tid of IDS) {
    const r = await c.query('SELECT id, report_json FROM tender_rp_reviews WHERE tender_id=$1', [tid]);
    if (!r.rows.length) continue;
    const row = r.rows[0];
    let rj = row.report_json;
    if (typeof rj === 'string') { try { rj = JSON.parse(rj); } catch (_) { rj = {}; } }
    rj = rj || {};
    const est = rj.asgard_smeta;
    if (!est) { out.push({ tid, err: 'нет сметы' }); continue; }

    const cat = rj.site_category || null;
    if (!cat) { out.push({ tid, err: 'нет категории' }); continue; }

    // Ставки берём из строк A (там настоящая цена, по которой посчитано).
    const rowsA = (est.rows || []).filter((x) => x && x.kind === 'line' && x.section === 'A');
    const pick = (code) => {
      const row = rowsA.find((x) => String(x.code || '').startsWith(code));
      return row ? Number(row.price) || null : null;
    };
    const rw = pick('A3');
    const rm = pick('A2');
    const ri = pick('A1');

    est.params = Object.assign({}, est.params || {}, {
      site_category: cat,
      rate_source_label: (CAT_RU[cat] || cat) + ' · тарифная сетка'
    });
    if (rw) est.params.rate_worker = rw;
    if (rm) est.params.rate_master = rm;
    if (ri) est.params.rate_itr = ri;

    rj.asgard_smeta = est;
    await c.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE id = $2',
      [JSON.stringify(rj), row.id]);
    out.push({ tid, cat, rate_worker: rw, rate_master: rm, rate_itr: ri });
  }
  await c.end();
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
"""
    node = node.replace("__IDS__", json.dumps(IDS))
    remote = "/tmp/fix_params.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(node)
    _, out, err = ssh.exec_command(f"cd /var/www/asgard-crm && node {remote}; rm -f {remote}", timeout=300)
    print(out.read().decode("utf-8", "replace").strip()[:1800])
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("STDERR:", e[:600])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

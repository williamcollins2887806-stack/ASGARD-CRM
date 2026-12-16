#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Нормализует источник МТР: заказчик / собственное / аренда / закупка.

── Зачем ────────────────────────────────────────────────────────────────
21 позиция осталась «purchase без цены». Это не всегда дыра: часть из них —
наше оборудование (леса, компрессор, установка УВД, эндоскоп) и материалы
заказчика («Задвижки ДУ 800 (поставляет Заказчик)»). Ставить им закупочную
цену неверно: оборудование у нас на балансе (амортизация в статье B4),
а материалы заказчика приходят бесплатно.

Правило по канону проекта:
  customer  — даёт заказчик, цена 0 законна;
  warehouse — наше со склада, цена 0 законна (амортизация отдельно);
  rent      — аренда, цена обязательна (без неё себестоимость занижена);
  purchase  — закупка, цена обязательна.

Скрипт меняет ТОЛЬКО source и помечает решение, цены не выдумывает.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]

# Правила классификации: (регексп по названию) → (source, пояснение)
CLASSIFY = [
    (r"заказчик|поставляет заказчик", "customer", "материал заказчика — цена 0 законна"),
    (r"кран\w*\s*(для монтажа|автомоб|самоходн)|манипулятор|автовышк", "rent",
     "аренда техники — нужна цена, иначе с/с занижена"),
    (r"леса|подмост|ограждени|грузозахват|строп", "warehouse",
     "наша оснастка со склада — амортизация в B4, не закупка"),
    # Оборудование, которым Асгард работает сам: установки высокого давления,
    # гидроочистки, пескоструй, компрессоры, эндоскопы. Покупать их в смету
    # под тендер нельзя — они на балансе.
    (r"компрессор|установк\w*\s*(увд|гидродинам|пескоструй)|пескоструйн|"
     r"эндоскоп|аппарат\w*\s*высокого давлени|насос\w*\s*(для|откачк)|"
     r"промывочн\w*\s*установк|увд|камат|hammelmann|авд\b", "warehouse",
     "наше оборудование — на балансе, амортизация в B4"),
    (r"светильник|фонар|вентилятор|газоанализатор|сиз|спецодежд|каск|перчатк",
     "purchase", "расходник/СИЗ — нужна цена"),
]


def classify(name: str):
    import re
    low = String = str(name or "").lower()
    for rx, src, note in CLASSIFY:
        if re.search(rx, low):
            return src, note
    return None, None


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
const RULES = __RULES__;
const IDS = __IDS__;

function classify(name) {
  const low = String(name || '').toLowerCase();
  for (const r of RULES) {
    if (new RegExp(r.rx).test(low)) return r;
  }
  return null;
}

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
    if (!est || !Array.isArray(est.mtr)) continue;

    const changes = [];
    for (const m of est.mtr) {
      const hasPrice = Number(m.price) > 0;
      if (hasPrice) continue;
      const rule = classify(m.name);
      if (!rule) {
        changes.push({ name: m.name, src: 'purchase', note: 'без цены — нужно КП' });
        continue;
      }
      if (m.source !== rule.src) {
        changes.push({ name: m.name, from: m.source, src: rule.src, note: rule.note });
        m.source = rule.src;
        m.source_note = rule.note;
      }
    }
    if (changes.length) {
      await c.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE id = $2',
        [JSON.stringify(rj), row.id]);
    }
    out.push({ tid, changes });
  }
  await c.end();
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
"""
    node = node.replace("__RULES__", json.dumps(
        [{"rx": rx, "src": src, "note": note} for rx, src, note in CLASSIFY],
        ensure_ascii=False))
    node = node.replace("__IDS__", json.dumps(IDS))

    remote = "/tmp/mtr_classify.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(node)
    _, out, err = ssh.exec_command(f"cd /var/www/asgard-crm && node {remote}; rm -f {remote}", timeout=600)
    o = out.read().decode("utf-8", "replace").strip()
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("STDERR:", e[:1000])
    # Компактный вывод: только то, что изменилось.
    try:
        data = json.loads(o)
    except Exception:
        print(o[:2000])
        return 0
    for row in data:
        if not row.get("changes"):
            continue
        print(f"\n#{row['tid']}:")
        for ch in row["changes"]:
            if ch.get("from"):
                print(f"    {str(ch['name'])[:44]:<44} {ch['from']} → {ch['src']}  ({ch['note']})")
            else:
                print(f"    {str(ch['name'])[:44]:<44} остаётся purchase ({ch['note']})")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

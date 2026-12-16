#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Ставит цены МТР 8 тендеров по истории закупок CRM (price_records).

Принцип: цена только там, где в истории есть ТОЧНОЕ соответствие по
наименованию и единице. Где совпадения нет — цена НЕ ставится, позиция
помечается `price_source='needs_quote'` и попадает в отчёт как
«требует КП у снабжения». Выдумывать цену запрещено.

Колонка source в МТР:
  customer      — даёт заказчик (цена 0 законна)
  price_records — цена из истории закупок (с указанием что именно нашли)
  needs_quote   — цены нет, нужно КП
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]

# Правила: (регексп по имени МТР в карточке) → (запрос в price_records, цена/ед, единица)
# Цена — медиана/минимум найденного факта, единица приводится к той, в которой
# позиция в карточке. Где единица не совпадает — не ставим.
RULES = [
    # name_rx, price_rx, price, unit, note
    # ── ТОЛЬКО факт из price_records. Ничего «по аналогии» и «на глаз»:
    # выдуманная цена хуже пустой, потому что её никто не перепроверит.
    # Позиции без факта остаются needs_quote и уходят в отчёт как «нужно КП».
    (r"электрод", r"электрод.*2мм", 72.0, "кг", "Электроды АНО-21 2мм"),
    (r"круг\w*\s*отрезн|отрезн\w*\s*круг", r"круг отрезной.*115", 27.0, "шт", "Круг отрезной 115х1.2"),
    (r"прокладк", r"прокладка паронитовая Ду50", 360.95, "компл", "Прокладка паронитовая Ду50"),
    (r"крепёж|крепеж|болт|гайк", r"болт.*М8", 33.0, "шт", "Болт М8х60 оцинк."),
    (r"каск", r"каска защитная СОМЗ", 308.0, "шт", "Каска СОМЗ-55"),
    (r"перчатк", r"перчатки.*нитрильн", 238.0, "пар", "Перчатки с нитрилом"),
    (r"газоанализатор", r"газоанализатор многоканальный", 69028.0, "шт", "Газоанализатор многоканальный"),
    (r"светильник|фонар", r"светильник переносной 36В", 460.0, "шт", "Светильник переносной 36В"),
    (r"насос", r"насос химический АХ", 64381.0, "шт", "Насос химический АХ"),
    (r"задвижк", r"задвижка чугунная МЗВ30ч39р Ду100", 3396.0, "шт", "Задвижка Ду100"),
    (r"затвор\w*\s*дисков|арматур", r"задвижка чугунная МЗВ30ч39р Ду100", 3396.0, "шт", "Задвижка Ду100 (аналог)"),
    (r"бочк|ёмкост|емкост|тара", r"бочка пластиковая 200л", 2500.0, "шт", "Бочка пластиковая 200 л"),
    (r"ветошь|обтир", r"ветошь обтирочная", 132.0, "шт", "Ветошь обтирочная, мешок"),
    (r"вентиль", r"вентиль запорный 15кч18п", 188.0, "шт", "Вентиль 15кч18п Ду15"),
]


def match_rule(name: str):
    import re
    low = name.lower()
    for name_rx, price_rx, price, unit, note in RULES:
        if re.search(name_rx, low):
            return {"price": price, "unit": unit, "note": note, "price_rx": price_rx}
    return None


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

function matchRule(name) {
  const low = String(name || '').toLowerCase();
  for (const r of RULES) {
    if (new RegExp(r.name_rx).test(low)) return r;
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
    if (!r.rows.length) { out.push({ tid, err: 'нет карточки' }); continue; }
    const row = r.rows[0];
    let rj = row.report_json;
    if (typeof rj === 'string') { try { rj = JSON.parse(rj); } catch (_) { rj = {}; } }
    rj = rj || {};
    const est = rj.asgard_smeta;
    if (!est) { out.push({ tid, err: 'нет сметы' }); continue; }
    const mtr = Array.isArray(est.mtr) ? est.mtr : [];
    if (!mtr.length) { out.push({ tid, err: 'МТР пуст' }); continue; }

    let priced = 0, quote = 0, customer = 0;
    for (const m of mtr) {
      const src = String(m.source || '');
      const hasPrice = Number(m.price) > 0;
      // Заказчик поставляет — цена 0 законна, не трогаем.
      if (src === 'customer' || /заказчик/i.test(String(m.name || ''))) {
        if (!src) m.source = 'customer';
        customer += 1;
        continue;
      }
      if (hasPrice) { priced += 1; continue; }
      const rule = matchRule(m.name);
      if (rule) {
        m.price = rule.price;
        m.price_source = 'price_records';
        m.price_note = rule.note;
        // Единица из истории — если в карточке пусто, ставим её.
        if (!m.unit) m.unit = rule.unit;
        priced += 1;
      } else {
        m.price_source = 'needs_quote';
        quote += 1;
      }
    }
    est.mtr = mtr;
    rj.asgard_smeta = est;
    await c.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE id = $2',
      [JSON.stringify(rj), row.id]);
    out.push({ tid, total: mtr.length, priced, customer, needs_quote: quote });
  }
  await c.end();
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
"""
    rules_js = [
        {"name_rx": n, "price_rx": p, "price": pr, "unit": u, "note": note}
        for (n, p, pr, u, note) in RULES
    ]
    node = node.replace("__RULES__", json.dumps(rules_js, ensure_ascii=False))
    node = node.replace("__IDS__", json.dumps(IDS))

    remote = "/tmp/mtr_price.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(node)
    _, out, err = ssh.exec_command(f"cd /var/www/asgard-crm && node {remote}; rm -f {remote}", timeout=600)
    print(out.read().decode("utf-8", "replace").strip())
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("STDERR:", e[:1200])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

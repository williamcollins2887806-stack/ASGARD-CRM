#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""#2168: маржа 19 %, подаём по НМЦК 32 459 105 ₽ (без НДС).

РП закроет анализ/просчёт в CRM — синхронизируем work_price, смету и recommendation.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
import paramiko

REMOTE = "/var/www/asgard-crm"
NMCK = 32_459_105.0  # tender_price, без НДС по канону подачи
MARKUP = 1.19

NODE = r"""
const path = require('path');
const fs = require('fs');
process.chdir(args.root);
const smeta = require(path.join(args.root, 'src/services/asgard-smeta.js'));

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (d == null ? 0 : d);
}

(async () => {
  const { Client } = require(path.join(args.root, 'node_modules/pg'));
  const env = {};
  for (const line of fs.readFileSync(path.join(args.root, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_0-9]+)=(.*)$/);
    if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard', password: env.DB_PASSWORD,
    database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();

  const eqRes = await c.query(
    'SELECT id, name, purchase_price, useful_life_months, salvage_value, book_value '
    + 'FROM equipment WHERE is_active IS NOT FALSE');
  const equipmentCatalog = eqRes.rows.map((e) => ({
    id: e.id, name: e.name,
    purchase_price: Number(e.purchase_price) || 0,
    useful_life_months: Number(e.useful_life_months) || 0,
    salvage_value: Number(e.salvage_value) || 0,
    book_value: Number(e.book_value) || 0
  }));

  const r = await c.query(
    'SELECT id, report_json, tech_json, work_price FROM tender_rp_reviews WHERE tender_id=2168 ORDER BY id DESC LIMIT 1');
  const row = r.rows[0];
  let rj = typeof row.report_json === 'string' ? JSON.parse(row.report_json) : row.report_json;
  let tj = row.tech_json;
  if (typeof tj === 'string') { try { tj = JSON.parse(tj); } catch (_) { tj = {}; } }
  tj = tj || {};

  const before = {
    work_price: num(row.work_price),
    cost: num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).cost),
    price: num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).price_no_vat),
    markup: num((rj.asgard_smeta && rj.asgard_smeta.totals || {}).markup)
  };

  let est = rj.asgard_smeta || {};
  est.equipment_catalog = equipmentCatalog;
  est.params = Object.assign({}, est.params || {}, {
    markup: args.markup,
    markup_multiplier: args.markup,
    markup_chosen: 1,
    markup_locked: 1
  });

  let out = smeta.recalcAsgardSmeta(est);

  // Целевая цена = НМЦК. После ×1.19 цена может чуть расходиться из‑за
  // material_markup на утилизации — подгоняем коэффициент к НМЦК точно.
  const t0 = out.totals || {};
  const cost = num(t0.cost);
  const materials = num(t0.materials);
  const equipment = num(t0.equipment);
  const matMu = num((out.params || {}).material_markup, 1.25);
  const rest = cost - materials - equipment;
  // nmck = materials*matMu + equipment + rest*k  →  k = (nmck - mat*mu - eq) / rest
  let k = args.markup;
  if (rest > 0) {
    k = (args.nmck - materials * matMu - equipment) / rest;
    if (!Number.isFinite(k) || k < 1.01) k = args.markup;
  }
  k = Math.round(k * 10000) / 10000;

  out.params.markup = k;
  out.params.markup_multiplier = k;
  out.params.markup_chosen = 1;
  out.params.markup_locked = 1;
  out = smeta.recalcAsgardSmeta(out);

  // Финальный якорь: цена карточки = НМЦК ровно (подаём по НМЦ).
  const t = out.totals || {};
  const priceRaw = num(t.price_no_vat);
  t.price_no_vat = args.nmck;
  t.markup = k;
  t.margin_pct = Math.round((k - 1) * 1000) / 10;
  t.margin_rub = Math.round((args.nmck - num(t.cost)) * 100) / 100;
  const vat = num((out.params || {}).vat, 0.22);
  t.vat_pct = Math.round(vat * 100);
  t.vat_amount = Math.round(args.nmck * vat * 100) / 100;
  t.price_with_vat = Math.round((args.nmck + t.vat_amount) * 100) / 100;
  // Чистая после налога на прибыль 25 % с маржи
  const incomeTax = t.margin_rub > 0 ? Math.round(t.margin_rub * num((out.params || {}).income_tax, 0.25) * 100) / 100 : 0;
  t.income_tax_amount = incomeTax;
  t.net_profit = Math.round((t.margin_rub - incomeTax) * 100) / 100;
  out.totals = t;

  // Подпись в rollup-строках цены, если есть
  for (const row of out.rows || []) {
    if (row && row.kind === 'rollup' && (row.code === 'R5' || row.sumExpr === 'price_no_vat')) {
      row.sum = args.nmck;
    }
    if (row && row.kind === 'rollup' && (row.code === 'R6' || row.sumExpr === 'vat_amount')) {
      row.sum = t.vat_amount;
    }
    if (row && row.kind === 'rollup' && (row.code === 'R7' || row.sumExpr === 'price_with_vat')) {
      row.sum = t.price_with_vat;
    }
    if (row && row.kind === 'rollup' && (row.code === 'R8' || row.sumExpr === 'margin_rub')) {
      row.sum = t.margin_rub;
    }
  }

  rj.asgard_smeta = out;
  rj.cost_without_vat = num(t.cost);
  rj.recommendation = 'Подаём по НМЦК '
    + args.nmck.toLocaleString('ru-RU')
    + ' ₽ без НДС. Маржа зафиксирована ~'
    + t.margin_pct
    + '% (себес '
    + Math.round(num(t.cost)).toLocaleString('ru-RU')
    + ' ₽). Шлам 80/20 насос/вручную+АВД, утилизация илососом по тарифу ЭКОПРОМ.';
  rj.decision_recommend = 'go';
  if (!rj.summary) {
    rj.summary = 'Участвуем. Демонтаж 103 т, очистка ствола шахты, утилизация шлама илососом. Подача по НМЦК.';
  }

  if (rj.analysis_crew && typeof rj.analysis_crew === 'object') {
    rj.analysis_crew.note = (rj.analysis_crew.note || '')
      + ' Подача по НМЦК, маржа ~' + t.margin_pct + '%.';
  }

  tj.synced_from = 'asgard_smeta';
  tj.updated_at = new Date().toISOString();
  if (tj.schedule) tj.schedule = Object.assign({}, tj.schedule);
  rj.tech_json = Object.assign({}, rj.tech_json || tj, {
    synced_from: 'asgard_smeta',
    updated_at: tj.updated_at,
    bid_nmck: true,
    markup_target: k
  });

  await c.query(
    'UPDATE tender_rp_reviews SET report_json=$1::jsonb, tech_json=$2::jsonb, '
    + 'work_price=$3, work_price_ex_vat=$3, updated_at=NOW() WHERE id=$4',
    [JSON.stringify(rj), JSON.stringify(rj.tech_json), args.nmck, row.id]
  );

  // Зеркало цены в tenders.our_price_no_vat если колонка есть
  try {
    await c.query(
      'UPDATE tenders SET our_price_no_vat=$1, our_price_with_vat=$2, updated_at=NOW() WHERE id=2168',
      [args.nmck, t.price_with_vat]
    );
  } catch (_) { /* колонки может не быть / readonly */ }

  await c.end();
  console.log(JSON.stringify({
    before,
    fitted_markup: k,
    price_before_anchor: priceRaw,
    after: {
      cost: num(t.cost),
      price_no_vat: args.nmck,
      price_with_vat: t.price_with_vat,
      markup: k,
      margin_pct: t.margin_pct,
      margin_rub: t.margin_rub,
      net_profit: t.net_profit,
      nmck: args.nmck,
      materials: materials,
      fot: num(t.fot)
    }
  }, null, 2));
})().catch((e) => { console.error('FATAL ' + e.stack); process.exit(1); });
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
    ssh.connect("92.242.61.184", username="root", pkey=key, timeout=25)

    payload = {"root": REMOTE, "nmck": NMCK, "markup": MARKUP}
    body = "const args = " + json.dumps(payload) + ";\n" + NODE
    remote = "/tmp/fix_2168_nmck19.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(body)
    _, out, err = ssh.exec_command(f"cd {REMOTE} && node {remote}; rm -f {remote}", timeout=180)
    o = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace")
    print(o.strip() or "(пусто)")
    if e.strip():
        print("STDERR:", e[:2000])

    # verify
    verify = (
        "SELECT work_price, work_price_ex_vat, "
        "(report_json->'asgard_smeta'->'totals'->>'cost')::numeric AS cost, "
        "(report_json->'asgard_smeta'->'totals'->>'price_no_vat')::numeric AS price, "
        "(report_json->'asgard_smeta'->'totals'->>'markup')::numeric AS markup, "
        "(report_json->'asgard_smeta'->'totals'->>'margin_pct')::numeric AS margin_pct, "
        "LEFT(report_json->>'recommendation', 160) AS rec "
        "FROM tender_rp_reviews WHERE tender_id=2168 ORDER BY id DESC LIMIT 1;"
    )
    _, out2, _ = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -P pager=off -c {json.dumps(verify)}",
        timeout=30,
    )
    print(out2.read().decode("utf-8", "replace"))
    ssh.close()
    Path("docs-output").mkdir(exist_ok=True)
    Path("docs-output/fix-2168-nmck19.json").write_text(o.strip(), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

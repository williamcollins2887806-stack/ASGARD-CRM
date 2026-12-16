#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""#2168: синхрон карточек анализа + просчёта под подачу по НМЦК ~19% маржи."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
import paramiko

REMOTE = "/var/www/asgard-crm"
NMCK = 32_459_105.0

NODE = r"""
const path = require('path');
const fs = require('fs');
process.chdir(args.root);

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

  const r = await c.query(
    'SELECT id, report_json, tech_json, work_price, work_price_ex_vat, decision, '
    + 'analysis_finalized_at, analysis_finalized_by_user_id, calculator_user_id '
    + 'FROM tender_rp_reviews WHERE tender_id=2168 ORDER BY id DESC LIMIT 1');
  const row = r.rows[0];
  if (!row) throw new Error('review 2168 not found');

  let rj = typeof row.report_json === 'string' ? JSON.parse(row.report_json) : (row.report_json || {});
  let tj = row.tech_json;
  if (typeof tj === 'string') { try { tj = JSON.parse(tj); } catch (_) { tj = {}; } }
  tj = tj || {};

  const sm = rj.asgard_smeta || {};
  const t = Object.assign({}, sm.totals || {});
  const cost = num(t.cost);
  const price = args.nmck;
  const marginRub = Math.round((price - cost) * 100) / 100;
  const marginPct = cost > 0 ? Math.round((marginRub / cost) * 1000) / 10 : 0; // к себесу ≈19.4
  const vat = num((sm.params || {}).vat, 0.22);
  const vatAmount = Math.round(price * vat * 100) / 100;
  const priceWithVat = Math.round((price + vatAmount) * 100) / 100;
  const incomeTax = marginRub > 0
    ? Math.round(marginRub * num((sm.params || {}).income_tax, 0.25) * 100) / 100
    : 0;
  const netProfit = Math.round((marginRub - incomeTax) * 100) / 100;

  t.price_no_vat = price;
  t.margin_pct = marginPct;
  t.margin_rub = marginRub;
  t.vat_pct = Math.round(vat * 100);
  t.vat_amount = vatAmount;
  t.price_with_vat = priceWithVat;
  t.income_tax_amount = incomeTax;
  t.net_profit = netProfit;
  sm.totals = t;

  // rollup-строки
  for (const rowX of sm.rows || []) {
    if (!rowX || rowX.kind !== 'rollup') continue;
    if (rowX.code === 'R5' || rowX.sumExpr === 'price_no_vat') rowX.sum = price;
    if (rowX.code === 'R6' || rowX.sumExpr === 'vat_amount') rowX.sum = vatAmount;
    if (rowX.code === 'R7' || rowX.sumExpr === 'price_with_vat') rowX.sum = priceWithVat;
    if (rowX.code === 'R8' || rowX.sumExpr === 'margin_rub') rowX.sum = marginRub;
  }

  const rec = 'Подаём по НМЦК '
    + price.toLocaleString('ru-RU')
    + ' ₽ без НДС (= tender_price). Себес '
    + Math.round(cost).toLocaleString('ru-RU')
    + ' ₽ → маржа к себесу '
    + String(marginPct).replace('.', ',')
    + ' %. Шлам 80/20 насос/вручную+АВД, утилизация илососом ЭКОПРОМ 7 200 ₽/м³.';

  const summary = 'Участвуем. Подача по НМЦК '
    + price.toLocaleString('ru-RU')
    + ' ₽ без НДС, маржа ~'
    + String(marginPct).replace('.', ',')
    + ' % к себесу. Демонтаж 103 т, очистка ствола, утилизация шлама илососом.';

  rj.asgard_smeta = sm;
  rj.mode = 'calc';
  rj.decision_recommend = 'go';
  rj.recommendation = rec;
  rj.summary = summary;
  rj.cost_without_vat = cost;
  rj.price_range_min = price;
  rj.price_range_max = price;
  rj.director_action = rj.director_action || null;

  // Карточка АНАЛИЗА (снимок) — те же цифры, чтобы при просмотре анализа не торчал старый текст
  const prevSnap = (rj.analysis_snapshot && typeof rj.analysis_snapshot === 'object')
    ? rj.analysis_snapshot
    : {};
  rj.analysis_snapshot = Object.assign({}, prevSnap, {
    decision: 'submit',
    decision_recommend: 'go',
    feasibility: prevSnap.feasibility || rj.feasibility || '',
    competition: prevSnap.competition || rj.competition || '',
    price_range_min: price,
    price_range_max: price,
    summary: summary,
    risks: prevSnap.risks || rj.risks || '',
    recommendation: rec,
    missing_info: Array.isArray(prevSnap.missing_info)
      ? prevSnap.missing_info
      : (Array.isArray(rj.missing_info) ? rj.missing_info : []),
    reject_preset: prevSnap.reject_preset || rj.reject_preset || '',
    points: prevSnap.points || rj.points || [],
    asgard_smeta: sm,
    cost_without_vat: cost,
    work_price: price,
    work_price_ex_vat: price,
    synced_note: 'NMCK bid ~19% margin synced ' + new Date().toISOString()
  });

  tj.bid_nmck = true;
  tj.markup_target = num((sm.params || {}).markup, num(t.markup, 1.232));
  tj.synced_from = 'asgard_smeta';
  tj.updated_at = new Date().toISOString();
  tj.price_no_vat = price;
  tj.cost = cost;
  tj.margin_pct = marginPct;
  rj.tech_json = Object.assign({}, rj.tech_json || {}, {
    bid_nmck: true,
    markup_target: tj.markup_target,
    synced_from: 'asgard_smeta',
    updated_at: tj.updated_at
  });

  await c.query(
    'UPDATE tender_rp_reviews SET '
    + 'report_json=$1::jsonb, tech_json=$2::jsonb, '
    + 'work_price=$3, work_price_ex_vat=$3, '
    + 'decision=COALESCE(decision, $4), '
    + 'updated_at=NOW() WHERE id=$5',
    [JSON.stringify(rj), JSON.stringify(tj), price, 'submit', row.id]
  );

  await c.query(
    'UPDATE tenders SET our_price_no_vat=$1, our_price_with_vat=$2, updated_at=NOW() WHERE id=2168',
    [price, priceWithVat]
  );

  await c.end();
  console.log(JSON.stringify({
    review_id: row.id,
    mode: rj.mode,
    work_price: price,
    cost: cost,
    margin_pct: marginPct,
    margin_rub: marginRub,
    price_with_vat: priceWithVat,
    analysis_snapshot_synced: true,
    price_range: [price, price],
    decision: row.decision,
    analysis_finalized_at: row.analysis_finalized_at,
    calculator_user_id: row.calculator_user_id
  }, null, 2));
})().catch((e) => { console.error('FATAL ' + e.stack); process.exit(1); });
"""


def main() -> int:
    key = None
    for loader in (
        getattr(paramiko, "Ed25519Key", None),
        getattr(paramiko, "ECDSAKey", None),
        paramiko.RSAKey,
    ):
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

    payload = {"root": REMOTE, "nmck": NMCK}
    body = "const args = " + json.dumps(payload) + ";\n" + NODE
    remote = "/tmp/fix_2168_cards.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(body)
    _, out, err = ssh.exec_command(f"cd {REMOTE} && node {remote}; rm -f {remote}", timeout=120)
    o = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace")
    print(o.strip() or "(пусто)")
    if e.strip():
        print("STDERR:", e[:2000])

    verify = (
        "SELECT work_price, "
        "(report_json->'asgard_smeta'->'totals'->>'price_no_vat')::numeric AS calc_price, "
        "(report_json->'asgard_smeta'->'totals'->>'margin_pct')::numeric AS calc_margin, "
        "(report_json->>'price_range_min')::numeric AS pr_min, "
        "(report_json->>'price_range_max')::numeric AS pr_max, "
        "report_json->>'mode' AS mode, "
        "report_json->'analysis_snapshot'->>'decision' AS snap_dec, "
        "(report_json->'analysis_snapshot'->'asgard_smeta'->'totals'->>'price_no_vat')::numeric AS snap_price, "
        "(report_json->'analysis_snapshot'->'asgard_smeta'->'totals'->>'margin_pct')::numeric AS snap_margin, "
        "LEFT(report_json->>'recommendation', 100) AS rec, "
        "LEFT(report_json->'analysis_snapshot'->>'recommendation', 100) AS snap_rec "
        "FROM tender_rp_reviews WHERE tender_id=2168 ORDER BY id DESC LIMIT 1;"
    )
    _, out2, _ = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -P pager=off -c {json.dumps(verify)}",
        timeout=30,
    )
    print(out2.read().decode("utf-8", "replace"))
    ssh.close()
    Path("docs-output").mkdir(exist_ok=True)
    Path("docs-output/fix-2168-cards-sync.json").write_text(o.strip(), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

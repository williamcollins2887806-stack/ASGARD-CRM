#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Аудит 8 тендеров на занижение себеса (класс дефектов #2168).

Проверки:
  1. analysis_crew.man_hours vs Σ mh dv_positions vs smeta.man_hours (stale crew)
  2. Шлам/ил/осадок: норма pump (0.13) при складировании в контейнер / ручной
  3. Демонтаж площадок/лестниц на «пожарной» норме без площадочной
  4. Шлам есть — утилизации/илососа/полигона нет
  5. D1/D2/B5 = 0 после Азот-калибровки
  6. cost/НМЦК и маржа: подозрительно огромный запас или цена >> НМЦК
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
import paramiko

REMOTE = "/var/www/asgard-crm"
IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]

NODE = r"""
const path = require('path');
const fs = require('fs');
process.chdir(args.root);

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (d == null ? 0 : d);
}
function txt(v) { return String(v == null ? '' : v); }
function lower(v) { return txt(v).toLowerCase(); }

const SLUDGE_RE = /шлам|нефтешлам|ил\b|осадк|пром\.?\s*пыл|хвост|кек\b/i;
const CONTAINER_RE = /контейнер|ёмкост|емкост|бочк|биг[- ]?бэг|мешк/i;
const PUMP_HINT = /насос|откач|илосос|вакуум|ассениз/i;
const MANUAL_HINT = /вручн|лопат|совк|АВД|авд|гидроструй|ручн/i;
const DEMOUNT_RE = /демонтаж|разборк/i;
const PLATFORM_RE = /площадк|лестниц|огражден|перил|настил/i;
const FIRE_LADDER_RE = /пожар/i;
const DISPOSAL_RE = /утилиз|полигон|экопром|илосос|захоронен|обезвреж|вывоз.*отход|отход.*вывоз|тариф.*отход/i;

function flagsForPos(p) {
  const name = txt(p.name || p.title || p.work_name || p.label);
  const code = txt(p.norm_code || p.code || p.gesn || p.rate_code);
  const method = lower(p.method || p.tech || p.norm_method || p.classify || p.kind || '');
  const note = txt(p.note || p.comment || '');
  const blob = name + ' ' + note + ' ' + method + ' ' + code;
  const mh = num(p.mh != null ? p.mh : (p.man_hours != null ? p.man_hours : p.hours));
  const qty = num(p.qty != null ? p.qty : p.volume);
  const rate = num(p.rate != null ? p.rate : p.norm != null ? p.norm : p.mh_per_unit);
  const out = [];

  const isSludge = SLUDGE_RE.test(blob);
  const isDemount = DEMOUNT_RE.test(blob) && PLATFORM_RE.test(blob);
  const looksPump = /pump|0\.13|0,13/i.test(method + ' ' + code + ' ' + txt(p.source))
    || (rate > 0 && rate <= 0.2)
    || /46-08-00[12]|насос/i.test(code + blob);
  const looksPickup = /pickup|101-02|19\.65|19,65/i.test(method + ' ' + code)
    || (rate >= 10 && rate <= 30);

  if (isSludge) {
    const intoContainer = CONTAINER_RE.test(blob);
    const saysPump = PUMP_HINT.test(blob) && !MANUAL_HINT.test(blob);
    const saysManual = MANUAL_HINT.test(blob) || intoContainer;
    if (looksPump && (intoContainer || saysManual) && !/80%|0\.8|насос.*20|split/i.test(blob)) {
      out.push({
        sev: 'high',
        kind: 'sludge_as_pump',
        name: name.slice(0, 120),
        qty, mh, rate, code,
        detail: 'шлам/ил похож на pump-норму при контейнере/ручном — риск как у #2168'
      });
    }
    if (looksPump && qty >= 50 && mh > 0 && mh < qty * 1.0) {
      out.push({
        sev: 'med',
        kind: 'sludge_mh_too_low',
        name: name.slice(0, 120),
        qty, mh, rate, code,
        detail: 'mh << объём шлама (подозрение на 0.13 чел·ч/м³)'
      });
    }
  }

  if (isDemount) {
    const fireNorm = FIRE_LADDER_RE.test(blob) || /59-01-003|15\.3|15,3/i.test(code + ' ' + txt(rate));
    const platformNorm = /09-03-030|25\.13|25,13/i.test(code + ' ' + txt(rate));
    if (fireNorm && !platformNorm && PLATFORM_RE.test(name) && !FIRE_LADDER_RE.test(name)) {
      out.push({
        sev: 'high',
        kind: 'demount_fire_ladder',
        name: name.slice(0, 120),
        qty, mh, rate, code,
        detail: 'площадки/лестницы на норме пожарных лестниц — занижение'
      });
    }
  }
  return out;
}

function scanRows(rows) {
  const flags = [];
  let hasSludge = false;
  let hasDisposal = false;
  let d1 = 0, d2 = 0, b5 = 0;
  for (const r of rows || []) {
    if (!r) continue;
    const code = String(r.code || '').toUpperCase();
    const name = txt(r.name || r.title || '');
    const sum = num(r.sum != null ? r.sum : r.total != null ? r.total : r.amount);
    if (code === 'D1') d1 = sum || num(r.price) * num(r.qty);
    if (code === 'D2') d2 = sum || num(r.price) * num(r.qty);
    if (code === 'B5') b5 = sum || num(r.price) * num(r.qty);
    const blob = name + ' ' + code + ' ' + txt(r.note);
    if (SLUDGE_RE.test(blob)) hasSludge = true;
    if (DISPOSAL_RE.test(blob)) hasDisposal = true;
    if (r.kind === 'line' || r.section === 'G' || r.section === 'E' || r.section === 'F') {
      if (DISPOSAL_RE.test(blob) && sum > 0) hasDisposal = true;
    }
  }
  return { flags, hasSludge, hasDisposal, d1, d2, b5 };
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

  const out = [];
  for (const tid of args.ids) {
    const tr = await c.query(
      'SELECT id, tender_price, our_price_no_vat, registry_status, tender_status FROM tenders WHERE id=$1',
      [tid]);
    const t = tr.rows[0] || {};
    t.title = '';
    const rr = await c.query(
      'SELECT id, work_price, work_price_ex_vat, decision, is_final, analysis_finalized_at, '
      + 'report_json, tech_json, updated_at '
      + 'FROM tender_rp_reviews WHERE tender_id=$1 ORDER BY id DESC LIMIT 1', [tid]);
    const row = rr.rows[0];
    if (!row) {
      out.push({ tid, error: 'no review' });
      continue;
    }
    let rj = row.report_json;
    if (typeof rj === 'string') rj = JSON.parse(rj);
    rj = rj || {};
    const sm = rj.asgard_smeta || {};
    const tot = sm.totals || {};
    const positions = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
    const crew = rj.analysis_crew || {};

    const mhPos = positions.reduce((s, p) => s + num(p.mh != null ? p.mh : p.man_hours), 0);
    const mhCrew = num(crew.man_hours);
    const mhSmeta = num(tot.man_hours);
    const issues = [];

    // 1) stale crew
    if (mhCrew > 0 && mhPos > 0) {
      const ratio = mhCrew / mhPos;
      if (ratio >= 1.5 || ratio <= 0.67) {
        issues.push({
          sev: 'high',
          kind: 'stale_analysis_crew',
          detail: 'analysis_crew.mh=' + mhCrew + ' vs Σ positions=' + Math.round(mhPos * 10) / 10
            + ' (×' + Math.round(ratio * 100) / 100 + ')'
        });
      }
    }
    if (mhSmeta > 0 && mhPos > 0) {
      const ratio = mhSmeta / mhPos;
      if (Math.abs(ratio - 1) > 0.15 && Math.abs(mhSmeta - mhPos) > 50) {
        issues.push({
          sev: 'med',
          kind: 'smeta_vs_positions_mh',
          detail: 'smeta.mh=' + mhSmeta + ' vs Σ positions=' + Math.round(mhPos * 10) / 10
        });
      }
    }

    // 2-3) positions
    const sludgePos = [];
    for (const p of positions) {
      const name = txt(p.name || p.title || '');
      if (SLUDGE_RE.test(name)) sludgePos.push({
        name: name.slice(0, 100),
        qty: num(p.qty != null ? p.qty : p.volume),
        mh: num(p.mh != null ? p.mh : p.man_hours),
        rate: num(p.rate != null ? p.rate : p.norm),
        code: txt(p.norm_code || p.code || p.gesn),
        method: txt(p.method || p.classify || p.norm_method)
      });
      for (const f of flagsForPos(p)) issues.push(f);
    }

    // also scan works in smeta
    for (const w of sm.works || []) {
      for (const f of flagsForPos(w)) {
        f.kind = 'smeta_' + f.kind;
        issues.push(f);
      }
    }

    const scan = scanRows(sm.rows || []);
    // sludge from positions or volume_summary
    const vol = txt(rj.volume_summary || rj.summary || '');
    const hasSludge = scan.hasSludge || sludgePos.length > 0 || SLUDGE_RE.test(vol);
    if (hasSludge && !scan.hasDisposal) {
      // check materials / mtr too
      const mtrBlob = JSON.stringify(rj.mtr || rj.mtr_suggestions || []).toLowerCase();
      const matOk = DISPOSAL_RE.test(mtrBlob)
        || DISPOSAL_RE.test(JSON.stringify(sm.materials || sm.mtr || []));
      if (!matOk) {
        issues.push({
          sev: 'high',
          kind: 'sludge_no_disposal',
          detail: 'есть шлам/ил в позициях, утилизации/илососа/полигона в смете не видно'
        });
      }
    }

    if (scan.d1 <= 0) issues.push({ sev: 'med', kind: 'd1_zero', detail: 'D1 доставка = 0 (дыра Азота)' });
    if (scan.d2 <= 0) issues.push({ sev: 'med', kind: 'd2_zero', detail: 'D2 проезд = 0 (дыра Азота)' });
    if (scan.b5 <= 0) issues.push({ sev: 'med', kind: 'b5_zero', detail: 'B5 расходники = 0 (дыра Азота)' });

    const nmck = num(t.tender_price);
    const cost = num(tot.cost);
    const price = num(tot.price_no_vat) || num(row.work_price);
    const marginToCost = cost > 0 ? Math.round(((price - cost) / cost) * 1000) / 10 : null;
    const costToNmck = nmck > 0 ? Math.round((cost / nmck) * 1000) / 10 : null;
    const priceToNmck = nmck > 0 ? Math.round((price / nmck) * 1000) / 10 : null;

    if (nmck > 0 && cost > 0 && costToNmck < 40) {
      issues.push({
        sev: 'med',
        kind: 'cost_far_below_nmck',
        detail: 'себес ' + costToNmck + '% от НМЦК — проверить, не забыты ли объёмы/нормы'
      });
    }
    if (nmck > 0 && price > nmck * 1.02) {
      issues.push({
        sev: 'low',
        kind: 'price_above_nmck',
        detail: 'цена ' + priceToNmck + '% НМЦК (выше НМЦ)'
      });
    }

    // severity rollup
    const sevRank = { high: 3, med: 2, low: 1 };
    let maxSev = 'ok';
    for (const i of issues) {
      if ((sevRank[i.sev] || 0) > (sevRank[maxSev] || 0)) maxSev = i.sev;
    }

    out.push({
      tid,
      title: t.title,
      registry_status: t.registry_status,
      nmck,
      cost: Math.round(cost * 100) / 100,
      price: Math.round(price * 100) / 100,
      work_price: num(row.work_price),
      margin_to_cost_pct: marginToCost,
      cost_to_nmck_pct: costToNmck,
      price_to_nmck_pct: priceToNmck,
      mh: { crew: mhCrew, positions: Math.round(mhPos * 10) / 10, smeta: mhSmeta },
      gaps: { d1: scan.d1, d2: scan.d2, b5: scan.b5 },
      sludge_positions: sludgePos,
      has_sludge: hasSludge,
      has_disposal: scan.hasDisposal,
      max_sev: maxSev,
      issues
    });
  }

  await c.end();
  console.log(JSON.stringify(out, null, 2));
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

    payload = {"root": REMOTE, "ids": IDS}
    body = "const args = " + json.dumps(payload) + ";\n" + NODE
    remote = "/tmp/audit_8_cost.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(body)
    _, out, err = ssh.exec_command(f"cd {REMOTE} && node {remote}; rm -f {remote}", timeout=180)
    o = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace")
    ssh.close()

    Path("docs-output").mkdir(exist_ok=True)
    Path("docs-output/audit-8-cost-under.json").write_text(o.strip(), encoding="utf-8")
    if e.strip():
        print("STDERR:", e[:2000], file=sys.stderr)

    try:
        data = json.loads(o)
    except Exception:
        print(o[:3000])
        return 1

    # human table
    print(f"{'tid':>5} {'sev':<5} {'cost/НМЦ%':>9} {'маржа%':>7} {'mh crew/pos':>14}  issues")
    print("-" * 100)
    for r in data:
        if r.get("error"):
            print(f"{r['tid']:>5} ERR {r['error']}")
            continue
        mh = r.get("mh") or {}
        mh_s = f"{mh.get('crew') or 0:.0f}/{mh.get('positions') or 0:.0f}"
        kinds = ",".join(sorted({i["kind"] for i in r.get("issues") or []})[:5]) or "—"
        print(
            f"{r['tid']:>5} {r.get('max_sev') or 'ok':<5} "
            f"{str(r.get('cost_to_nmck_pct')):>9} {str(r.get('margin_to_cost_pct')):>7} "
            f"{mh_s:>14}  {kinds}"
        )

    print("\n=== HIGH / MED детали (кроме уже починенного класса #2168) ===")
    for r in data:
        bad = [i for i in (r.get("issues") or []) if i.get("sev") in ("high", "med")]
        if not bad:
            continue
        if r["tid"] == 2168 and all(
            i["kind"] in ("price_above_nmck",) or "2168" in str(i.get("detail", ""))
            for i in bad
        ):
            pass
        print(f"\n#{r['tid']} [{r.get('registry_status')}] {r.get('title') or ''}")
        print(
            f"  cost={r.get('cost')} price={r.get('price')} nmck={r.get('nmck')} "
            f"cost/nmck={r.get('cost_to_nmck_pct')}% margin={r.get('margin_to_cost_pct')}%"
        )
        print(f"  mh crew/pos/smeta={r.get('mh')}  D1/D2/B5={r.get('gaps')}")
        if r.get("sludge_positions"):
            for sp in r["sludge_positions"][:5]:
                print(f"  sludge: {sp}")
        for i in bad:
            print(f"  ! [{i['sev']}] {i['kind']}: {i.get('detail') or i.get('name')}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

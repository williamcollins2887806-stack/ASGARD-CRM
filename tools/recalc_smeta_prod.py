#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Пересчёт сметы 8 тендеров на реальных ставках тарифной сетки.

Что делает:
  1. Читает report_json каждого тендера.
  2. Берёт категорию (уже поставлена по документам).
  3. Ставит rate_worker/rate_master из field_tariff_grid по категории.
  4. Пересчитывает asgard_smeta тем же движком, что и сервер.
  5. Сохраняет обратно, трогая ТОЛЬКО asgard_smeta и ставки.

Почему на сервере, а не здесь: движок сметы живёт в JS
(`src/services/asgard-smeta.js`), поэтому вызываем node на проде —
иначе локальная копия может разойтись с тем, что реально считает прод.

Просчёты НЕ закрываются: меняются только суммы.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

REMOTE = "/var/www/asgard-crm"

# Node-скрипт исполняется на проде: тот же движок сметы, что у сервиса.
NODE_SCRIPT = r"""
const path = require('path');
process.chdir(args.root);
const smeta = require(path.join(args.root, 'src/services/asgard-smeta.js'));

// Ставки считаем прямо из field_tariff_grid: модуль site-rates ещё не на проде.
// Логика 1:1 с src/services/site-rates.js — берём «полный функционал» и
// «мастер ответственный», иначе первую подходящую роль категории.
async function ratesFor(c, cat) {
  const r = await c.query(
    'SELECT position_name, rate_per_shift FROM field_tariff_grid ' +
    'WHERE is_active = true AND category = $1 ORDER BY points', [cat]);
  const pick = (re) => {
    const hit = r.rows.find((x) => re.test(String(x.position_name || '')));
    const v = hit ? Number(hit.rate_per_shift) : 0;
    return Number.isFinite(v) && v > 0 ? v : null;
  };
  const worker = pick(/Слесарь.*полный функционал/i) || pick(/^Слесарь/i);
  const master = pick(/Мастер ответственный/i) || pick(/^Мастер/i);
  return { rate_worker: worker, rate_master: master };
}

(async () => {
  const { Client } = require(path.join(args.root, 'node_modules/pg'));
  // Параметры БД берём из окружения сервиса — не хардкодим пароль.
  const env = {};
  const fs = require('fs');
  const envPath = path.join(args.root, '.env');
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_0-9]+)=(.*)$/);
    if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1',
    port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard',
    password: env.DB_PASSWORD,
    database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();

  // ── Каталог оборудования для амортизации (22.11.2026) ─────────────────
  // B4 считает износ нашего оборудования, но цены и сроки службы живут
  // в CRM (`equipment`), а не в карточке тендера. Грузим один раз на прогон.
  const eqRes = await c.query(
    'SELECT id, name, purchase_price, useful_life_months, salvage_value, book_value '
    + 'FROM equipment WHERE is_active IS NOT FALSE');
  const equipmentCatalog = eqRes.rows.map((e) => ({
    id: e.id,
    name: e.name,
    purchase_price: Number(e.purchase_price) || 0,
    useful_life_months: Number(e.useful_life_months) || 0,
    salvage_value: Number(e.salvage_value) || 0,
    book_value: Number(e.book_value) || 0
  }));

  const ids = args.ids;
  const out = [];
  for (const tid of ids) {
    const r = await c.query('SELECT id, report_json FROM tender_rp_reviews WHERE tender_id=$1', [tid]);
    if (!r.rows.length) { out.push({ tid, err: 'нет карточки' }); continue; }
    const row = r.rows[0];
    let rj = row.report_json;
    if (typeof rj === 'string') { try { rj = JSON.parse(rj); } catch (_) { rj = {}; } }
    rj = rj || {};

    const cat = rj.site_category || null;
    if (!cat) { out.push({ tid, err: 'нет категории' }); continue; }
    const rr = await ratesFor(c, cat);
    if (!rr.rate_worker) { out.push({ tid, cat, err: 'нет ставки в сетке' }); continue; }

    const est = rj.asgard_smeta;
    if (!est || !Array.isArray(est.rows) || !est.rows.length) {
      out.push({ tid, cat: rr.category, err: 'сметы нет — не пересчитываю' });
      continue;
    }

    const beforeParams = (est.params || {});
    const before = {
      cost: beforeParams.__x, rate_worker: beforeParams.rate_worker,
      cost_total: (est.totals || {}).cost,
      price_no_vat: (est.totals || {}).price_no_vat
    };

    // Ставим реальные ставки и пересчитываем тем же движком.
    // ── Часы ДВ → смета (22.11.2026) ────────────────────────────────────
    // Смета считала ФОТ от бригады × срок, а не от трудозатрат позиций.
    // После пересчёта норм (демонтаж 4578→1576, откачка ×0,13, магнетит
    // 263→1692) часы в ДВ менялись, а смета оставалась прежней — расхождение
    // до 4 раз (нашлось на #2172). Передаём сумму `mh` как `man_hours`:
    // движок берёт её приоритетно (asgard-smeta.js: mhDeclared).
    const posList = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
    const mhSum = posList.reduce((s, p) => s + (Number(p && p.mh) > 0 ? Number(p.mh) : 0), 0);
    // ── Срок из часов и состава (22.11.2026) ──────────────────────────────
    // `asgard_smeta.works` у этих карточек пуст, поэтому движок не мог
    // вывести срок и брал старый `params.work_days` (на #2172 — 26 суток
    // вместо 14). Считаем здесь по той же формуле, что в карточке:
    //   срок = чел·ч / (исполнители × смены × производительные часы).
    const acRolesPre = (rj.analysis_crew && Array.isArray(rj.analysis_crew.roles))
      ? rj.analysis_crew.roles : [];    const execPre = acRolesPre.reduce((s, r) => s + (
      ['itr', 'master', 'safety', 'pto'].includes(String(r.role_code)) ? 0 : (Number(r.count) || 0)), 0);
    // Смены берём как у состава (ac) — он главнее. Ранее здесь приоритет был
    // у params.shifts_per_day, и на #2181 срок посчитался по 2 сменам, а
    // состав применился с 1 сменой → смета платила 168 ч при 421 по нормам.
    const shiftsPre = Number((rj.analysis_crew && rj.analysis_crew.shifts_per_day)
      || (est.params && est.params.shifts_per_day)) || 2;
    const shiftHrsPre = Number((est.params && est.params.shift_hours) || (rj.analysis_crew && rj.analysis_crew.shift_hours)) || 12;
    const hNetDayPre = Math.max(1, shiftHrsPre - 165 / 60) * Math.max(1, shiftsPre);
    const daysFromMh = (execPre > 0 && mhSum > 0)
      ? Math.max(1, Math.round(mhSum / (execPre * hNetDayPre) * 1000) / 1000) : 0;
    // ── Состав бригады: analysis_crew главнее снимка сметы (22.11.2026) ──
    // `asgard_smeta.crew` — это копия состава на момент сборки сметы. Если РП
    // потом правил бригаду в карточке (analysis_crew), смета продолжала
    // платить старый состав: на #2172 в смете остался «1 слесарь» при 8
    // реальных, и ФОТ был занижен в 8 раз. Переносим состав перед пересчётом.
    const ac = rj.analysis_crew;
    if (ac && Array.isArray(ac.roles) && ac.roles.length) {
      est.crew = ac.roles.map((r) => ({
        role: r.role,
        role_code: r.role_code,
        code: r.role_code,
        count: Number(r.count) || 0,
        shifts_per_day: r.shifts_per_day != null ? Number(r.shifts_per_day) : null,
        shifts_locked: r.shifts_locked === true || Number(r.shifts_per_day) > 0,
        source: 'staff'
      })).filter((c) => c.count > 0);
      if (Number(ac.shift_hours) > 0) est.params = Object.assign({}, est.params || {}, { shift_hours: Number(ac.shift_hours) });
      if (Number(ac.shifts_per_day) > 0) est.params = Object.assign({}, est.params || {}, { shifts_per_day: Number(ac.shifts_per_day) });    }
    est.params = Object.assign({}, est.params || {}, {
      rate_worker: rr.rate_worker,
      rate_master: rr.rate_master,
      site_category: rr.category,
      ...(mhSum > 0 ? { man_hours: Math.round(mhSum) } : {}),
      ...(daysFromMh > 0 ? { work_days: daysFromMh } : {})
    });
    // Каталог нужен движку, чтобы посчитать износ склада в B4.
    est.equipment_catalog = equipmentCatalog;
    let recomputed;
    try {
      recomputed = smeta.recalcAsgardSmeta(est);
    } catch (e) {
      out.push({ tid, cat: rr.category, err: 'recalc: ' + e.message });
      continue;
    }
    rj.asgard_smeta = recomputed;

    // ── Цена работ в поле карточки (канон D-173: без НДС) ────────────────
    // Пересчёт сметы не менял `work_price`, и очередь продолжала показывать
    // старую сумму (на ставке 22 000). Порог согласования директора
    // сравнивается именно с этим полем, поэтому его надо синхронизировать.
    const newPrice = Number((recomputed.totals || {}).price_no_vat) || 0;

    await c.query(
      'UPDATE tender_rp_reviews SET report_json = $1::jsonb, work_price = $2 WHERE id = $3',
      [JSON.stringify(rj), newPrice, row.id]);

    const t = recomputed.totals || {};
    out.push({
      tid, cat: rr.category,
      rate_worker: rr.rate_worker, rate_master: rr.rate_master,
      cost_before: before.cost_total, cost_after: t.cost,
      price_before: before.price_no_vat, price_after: t.price_no_vat
    });
  }
  await c.end();
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
"""


def main() -> int:
    ids = sys.argv[1:] or ["2168", "2170", "2172", "2176", "2181", "2187", "2189", "2190"]
    ids = [int(x) for x in ids]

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

    body = NODE_SCRIPT.replace("args.ids", json.dumps(ids)).replace("args.root", json.dumps(REMOTE))
    remote = "/tmp/recalc_smeta.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(body)
    _, out, err = ssh.exec_command(f"cd {REMOTE} && node {remote}; rm -f {remote}", timeout=600)
    o = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace")
    print(o.strip() or "(пусто)")
    if e.strip():
        print("\nSTDERR:", e[:1500])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

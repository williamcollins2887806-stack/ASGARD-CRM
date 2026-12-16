#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Применение плана правок РП (из Excel) на прод.

── Что делает ──────────────────────────────────────────────────────────
Для каждого тендера из плана:
  1. В `dv_positions` находит позицию по названию и ставит новые часы.
     `labor_mode = 'hours'` — это ПРАВКА РП, не норма: сохраняем причину
     в `norm_note` и помечаем `is_labor_input`, чтобы при следующем
     автопересчёте её не перебили нормой.
  2. В `analysis_crew.roles` ставит людей и смены по роли.
  3. В `asgard_smeta.params` ставит ставки/налоги/наценку.
  4. Синхронизирует `tech_json` (иначе карточка покажет старое).
  5. Пересчитывает смету тем же движком.

── Почему часы РП главнее нормы ────────────────────────────────────────
Если человек поправил часы и написал причину — это его решение и его
ответственность. Автоподбор не должен молча вернуть норму. Поэтому
`labor_mode = 'hours'` + `is_labor_input = true`: движок сметы считает
по `man_hours` (сумма mh), а следующий пересчёт норм не тронет позицию.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

ROOT = "/var/www/asgard-crm"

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
const smeta = require(path.join(ROOT, 'src/services/asgard-smeta.js'));

const PLAN = __PLAN__;
const LOSS_MIN_DEFAULT = 165;

function rateFor(code, params) {
  if (code === 'itr') return Number(params.rate_itr);
  if (code === 'master') return Number(params.rate_master);
  return Number(params.rate_worker);
}

(async () => {
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard', password: env.DB_PASSWORD, database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();

  // Каталог оборудования нужен для амортизации B4.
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

  const out = [];

  for (const t of PLAN.tenders) {
    const tid = t.tid;
    const r = await c.query('SELECT id, report_json FROM tender_rp_reviews WHERE tender_id = $1', [tid]);
    if (!r.rows.length) { out.push({ tid, err: 'нет карточки' }); continue; }
    const row = r.rows[0];
    let rj = row.report_json;
    if (typeof rj === 'string') rj = JSON.parse(rj);

    const applied = { tid, works: 0, crew: 0, params: 0 };

    // ── 1. Работы ────────────────────────────────────────────────────────
    // Сопоставление по ИНДЕКСУ в ведомости, а не по названию: на #2170
    // «Песко-дробеструйная очистка… 303А» и «…303Б» обрезаются до одинаковых
    // 60 символов, и правка попадала не в ту позицию. Индекс стабилен.
    const positions = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
    for (const w of (t.works || [])) {
      if (w.note_only) continue;
      const idx = Number(w.idx) > 0 ? Number(w.idx) - 1 : -1;
      const p = (idx >= 0 && idx < positions.length) ? positions[idx]
        : positions.find((x) => String(x.name || '').slice(0, 60) === String(w.name || '').slice(0, 60));
      if (!p) { out.push({ tid, warn: 'позиция не найдена: ' + String(w.name).slice(0, 40) }); continue; }
      p.mh_was = Number(p.mh) || 0;
      p.mh = Number(w.mh_new);
      p.labor_mode = 'hours';
      p.is_labor_input = true;
      p.volume_source = 'rp';
      p.norm_note = 'ПРАВКА РП: ' + (w.why || '(причина не указана)');
      delete p.norm_code;
      delete p.norm_source;
      applied.works += 1;
    }
    // Причины без правки часов — тоже сохраняем
    for (const w of (t.works || [])) {
      if (!w.note_only) continue;
      const idx = Number(w.idx) > 0 ? Number(w.idx) - 1 : -1;
      const p = (idx >= 0 && idx < positions.length) ? positions[idx] : null;
      if (p && w.why) p.norm_note = String(w.why);
    }

    // ── 2. Состав бригады ────────────────────────────────────────────────
    const ac = rj.analysis_crew || {};
    const roles = Array.isArray(ac.roles) ? ac.roles : [];
    for (const cw of (t.crew || [])) {
      const code = String(cw.code || '');
      const hit = roles.find((x) => String(x.role_code || '') === code)
        || roles.find((x) => String(x.role || '') === String(cw.role || ''));
      if (!hit) continue;
      hit.count = Number(cw.count);
      hit.shifts_per_day = Number(cw.shifts) || 1;
      hit.shifts_locked = true;
      if (cw.why) hit.note = String(cw.why);
      applied.crew += 1;
    }
    ac.roles = roles;
    ac.source = 'rp';
    ac.locked_by_rp = true;
    rj.analysis_crew = ac;

    // ── 3. Параметры сметы ───────────────────────────────────────────────
    const est = rj.asgard_smeta || {};
    est.params = Object.assign({}, est.params || {}, t.params || {});
    if (Number(t.params && t.params.man_hours) === undefined) { /* noop */ }
    // Часы и срок — из правленых позиций
    const mhSum = positions.reduce((s, p) => s + (Number(p.mh) > 0 ? Number(p.mh) : 0), 0);
    est.params.man_hours = Math.round(mhSum);
    const shifts = Number(est.params.shifts_per_day) || 1;
    const shiftH = Number(est.params.shift_hours) || 12;
    const lossMin = Number(est.params.loss_min) > 0 ? Number(est.params.loss_min) : LOSS_MIN_DEFAULT;
    const execN = roles.reduce((s, x) => s + (
      ['itr', 'master', 'safety', 'pto', 'observer'].includes(String(x.role_code)) ? 0 : Number(x.count || 0)), 0);
    const hNetDay = Math.max(1, shiftH - lossMin / 60) * Math.max(1, shifts);
    if (execN > 0 && mhSum > 0) {
      est.params.work_days = Math.max(1, Math.round(mhSum / (execN * hNetDay) * 1000) / 1000);
    }
    // Состав в смету — чтобы A3 считался по правленым людям
    est.crew = roles.map((x) => ({
      role: x.role, role_code: x.role_code, code: x.role_code,
      count: Number(x.count) || 0,
      shifts_per_day: x.shifts_per_day != null ? Number(x.shifts_per_day) : null,
      shifts_locked: true, source: 'staff'
    })).filter((x) => x.count > 0);
    est.equipment_catalog = equipmentCatalog;

    let recomputed;
    try {
      recomputed = smeta.recalcAsgardSmeta(est);
    } catch (e) {
      out.push({ tid, err: 'recalc: ' + e.message });
      continue;
    }
    rj.asgard_smeta = recomputed;
    applied.params = 1;

    // ── 4. tech_json ← смета ─────────────────────────────────────────────
    const tj = (rj.tech_json && typeof rj.tech_json === 'object') ? rj.tech_json : {};
    tj.crew = (recomputed.crew || []).map((x) => ({
      role: x.role, role_code: x.role_code, count: x.count,
      shifts_per_day: x.shifts_per_day, shifts_locked: x.shifts_locked
    }));
    tj.mtr = (recomputed.mtr || []).map((m) => ({
      name: m.name, qty: m.qty, unit: m.unit, source: m.source, kind: m.kind,
      is_equipment: m.is_equipment, price: m.price, note: m.note || ''
    }));
    tj.schedule = Object.assign({}, tj.schedule || {}, {
      work_days: est.params.work_days,
      shift_hours: est.params.shift_hours,
      shifts_per_day: est.params.shifts_per_day
    });
    tj.man_hours_total = (recomputed.totals || {}).man_hours;
    tj.synced_from = 'rp-excel';
    tj.updated_at = new Date().toISOString();
    rj.tech_json = tj;

    const price = Number((recomputed.totals || {}).price_no_vat) || 0;
    await c.query(
      'UPDATE tender_rp_reviews SET report_json = $1::jsonb, work_price = $2 WHERE id = $3',
      [JSON.stringify(rj), price, row.id]);

    out.push({
      tid: applied.tid, works: applied.works, crew: applied.crew,
      mh: Math.round(mhSum), days: est.params.work_days,
      cost: Math.round((recomputed.totals || {}).cost || 0),
      price: Math.round(price)
    });
  }

  await c.end();
  console.log(JSON.stringify(out, null, 1));
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
"""


def _connect():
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
    return ssh


def apply(plan: dict) -> int:
    ssh = _connect()
    script = NODE.replace("__PLAN__", json.dumps(plan, ensure_ascii=False))
    remote = "/tmp/apply_rp_plan.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(script)
    _, out, err = ssh.exec_command(f"cd {ROOT} && node {remote}; rm -f {remote}", timeout=420)
    print(out.read().decode("utf-8", "replace").strip()[:4000])
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:800])
        ssh.close()
        return 1
    ssh.close()
    return 0


def main() -> int:
    p = Path(__file__).resolve().parent.parent / "docs-output" / "rp-edits-plan.json"
    if not p.exists():
        print("нет плана:", p, "— сначала import_rp_edits.py")
        return 1
    plan = json.loads(p.read_text(encoding="utf-8"))
    return apply(plan)


if __name__ == "__main__":
    raise SystemExit(main())

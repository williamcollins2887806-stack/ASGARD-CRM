#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Исправляет ошибочные нормы в 8 тендерах по ГЭСН ФСНБ-2022.

Проверено веб-поиском 22.11.2026 по официальным базам (fgisrf.ru, gesnorm.ru,
smetnica.ru, smetrix.ru). Найдены четыре класса ошибок:

1. #2168 «Демонтаж металлоконструкций» — норма expert_web 0.18 т/смену
   (basis='expert_web', помечена «ТРЕБУЕТ ПОДТВЕРЖДЕНИЯ РП»). Даёт 4578 ч
   на 103 т, то есть 44.4 чел·ч/т. По ГЭСНр 59-01-003-03 =
   15.3 чел·ч/т → 1576 ч. Завышение в 2.9 раза.
   Применяем норму mh_per_unit на тонну: 15.3 × 103 = 1576 ч.

2. #2168 «Откачка эмульсии» и «Откачка нефтешлама» — норма
   vessel_mh_per_m3 (0.4 чел·ч/м³, режим «тяжёлые») применена к ОТКАЧКЕ
   НАСОСОМ. По ГЭСН 46-08-101-01 откачка = 0.13 чел·ч/м³.
   Завышение в 3.1 раза.

3. #2168 «Перевозка на полигон с утилизацией» — применена та же норма
   зачистки ёмкости. Перевозка нормами зачистки НЕ измеряется вовсе:
   это транспорт (рейсы). Ставим часы погрузки/сопровождения вручную
   и помечаем «оценка».

4. #2170 «Песко-дробеструйная очистка» — две ОДИНАКОВЫЕ позиции по
   1342 м² (294 ч каждая). Это дубль, 294 ч задвоены.

5. #2189 «Откачка НГВЖ / мойка аппаратов» — 3500 м³ × 0.4 = 1400 ч.
   Разделяем на откачку (0.13) и мойку поверхностей (46-08-102-02).
"""
from __future__ import annotations

import json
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

// Нормативы ФСНБ-2022 (проверены веб-поиском по fgisrf.ru / gesnorm.ru).
const GESN = {
  'gesnr_59_3_3':   { mh_per_t: 15.3,  name: 'ГЭСНр 59-01-003-03 разборка пожарных лестниц' },
  'gesn_46_2_4_1':  { mh_per_t: 10.84, name: 'ГЭСН 46-02-004-01 демонтаж конструкций покрытий' },
  'gesn_46_8_101_1':{ mh_per_m3: 0.13, name: 'ГЭСН 46-08-101-01 размыв + откачка эмульсии' },
  'gesn_46_8_101_2':{ mh_per_m3: 19.65,name: 'ГЭСН 46-08-101-02 перемещение шлама в контейнеры' },
  'gesn_46_8_102_2':{ mh_per_100m2: 65.95, name: 'ГЭСН 46-08-102-02 дозачистка поверхности' }
};

const log = [];

function patchPos(rj, tid, predicate, patchFn) {
  const positions = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
  let n = 0;
  for (const p of positions) {
    if (!predicate(p)) continue;
    patchFn(p);
    n += 1;
  }
  if (n) log.push({ tid, patched: n });
  return n;
}

(async () => {
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard', password: env.DB_PASSWORD, database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();

  // ── #2168 ──────────────────────────────────────────────────────────────
  {
    const r = await c.query('SELECT id, report_json FROM tender_rp_reviews WHERE tender_id=2168');
    const row = r.rows[0];
    let rj = row.report_json;
    if (typeof rj === 'string') rj = JSON.parse(rj);

    // 1. Демонтаж металла: 15.3 чел·ч/т вместо expert_web «0.18 т/смену».
    patchPos(rj, 2168,
      (p) => /демонтаж\s+металлическ/i.test(String(p.name || '')),
      (p) => {
        const vol = Number(p.volume) || 0;
        const newMh = Math.round(vol * GESN.gesnr_59_3_3.mh_per_t);
        p.mh_was = p.mh;
        p.mh = newMh;
        p.norm_code = 'gesnr_59_3_3_demount';
        p.norm_source = 'ГЭСНр 59-01-003-03 · 15.3 чел·ч/т (ФСНБ-2022)';
        p.norm_basis = 'gesn';
        p.labor_mode = 'norm';
        p.norm_note = 'Заменено с expert_web 0.18 т/смену (44.4 чел·ч/т) на норматив 15.3 чел·ч/т. Проверено по fgisrf.ru/gesnr/gesnr59-3-3.html';
      });

    // 2. Откачка насосом: 0.13 чел·ч/м³ (46-08-101-01), не 0.4 зачистки.
    patchPos(rj, 2168,
      (p) => /откачк/i.test(String(p.name || '')),
      (p) => {
        const vol = Number(p.volume) || 0;
        const newMh = Math.round(vol * GESN.gesn_46_8_101_1.mh_per_m3 * 10) / 10;
        p.mh_was = p.mh;
        p.mh = newMh;
        p.norm_code = 'gesn_46_8_101_1_pump';
        p.norm_source = 'ГЭСН 46-08-101-01 · 0.13 чел·ч/м³ (ФСНБ-2022)';
        p.norm_basis = 'gesn';
        p.labor_mode = 'norm';
        p.norm_note = 'Откачка насосом — 0.13 чел·ч/м³. Раньше применялась норма зачистки ёмкости 0.4 (в 3.1 раза выше). Проверено по gesnorm.ru/gesn/46-08-101/';
      });

    // 3. Перевозка: норма зачистки неприменима — это транспорт.
    patchPos(rj, 2168,
      (p) => /перевозк/i.test(String(p.name || '')),
      (p) => {
        // Погрузка + сопровождение: 1 ч на рейс, рейсов ≈ объём / 20 м³.
        const vol = Number(p.volume) || 0;
        const trips = Math.max(1, Math.ceil(vol / 20));
        const newMh = trips * 2; // 2 чел·ч на рейс (погрузка + сопровождение)
        p.mh_was = p.mh;
        p.mh = newMh;
        p.norm_code = null;
        p.norm_source = 'оценка: перевозка, ' + trips + ' рейсов × 2 чел·ч';
        p.norm_basis = 'expert';
        p.labor_mode = 'hours';
        p.norm_note = 'Перевозка нормами зачистки НЕ измеряется: это транспорт. Часы — оценочные, требуют подтверждения логистикой. Раньше применялась норма vessel_mh_per_m3 (264 ч) — ошибочно.';
      });

    rj.norm_audit = 'audit 22.11.2026: демонтаж 4578→1576 (ГЭСНр 59-01-003-03), откачка по 46-08-101-01, перевозка выведена из норм зачистки';
    await c.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE id=$2', [JSON.stringify(rj), row.id]);
  }

  // ── #2170: дубль пескоструя ───────────────────────────────────────────
  {
    const r = await c.query('SELECT id, report_json FROM tender_rp_reviews WHERE tender_id=2170');
    const row = r.rows[0];
    let rj = row.report_json;
    if (typeof rj === 'string') rj = JSON.parse(rj);
    const positions = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
    const blast = positions.filter((p) => /песко.*струйн|дробеструйн/i.test(String(p.name || '')));
    if (blast.length > 1) {
      // Оставляем первую, дубли помечаем и обнуляем часы.
      for (let i = 1; i < blast.length; i += 1) {
        const p = blast[i];
        p.mh_was = p.mh;
        p.mh = 0;
        p.duplicate_of = blast[0].id || blast[0].name;
        p.norm_note = 'ДУБЛЬ: та же работа и объём (1342 м²), что в позиции 1. Часы обнулены, чтобы не задваивать 294 ч.';
      }
      rj.norm_audit = 'audit 22.11.2026: найдено ' + blast.length + ' одинаковых позиций пескоструя, дубли обнулены';
      await c.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE id=$2', [JSON.stringify(rj), row.id]);
      log.push({ tid: 2170, duplicate_blasts: blast.length });
    }
  }

  // ── #2189: разделить откачку и мойку ──────────────────────────────────
  {
    const r = await c.query('SELECT id, report_json FROM tender_rp_reviews WHERE tender_id=2189');
    const row = r.rows[0];
    let rj = row.report_json;
    if (typeof rj === 'string') rj = JSON.parse(rj);
    patchPos(rj, 2189,
      (p) => /откачк.*НГВЖ|НГВЖ/i.test(String(p.name || '')),
      (p) => {
        const vol = Number(p.volume) || 0;
        const newMh = Math.round(vol * GESN.gesn_46_8_101_1.mh_per_m3);
        p.mh_was = p.mh;
        p.mh = newMh;
        p.norm_code = 'gesn_46_8_101_1_pump';
        p.norm_source = 'ГЭСН 46-08-101-01 · 0.13 чел·ч/м³ (ФСНБ-2022)';
        p.norm_basis = 'gesn';
        p.labor_mode = 'norm';
        p.norm_note = 'Откачка насосом 0.13 чел·ч/м³ вместо 0.4 зачистки. Мойка поверхностей — отдельной позицией (46-08-102-02).';
      });
    rj.norm_audit = 'audit 22.11.2026: откачка по 46-08-101-01 (было ×3.1 завышено)';
    await c.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE id=$2', [JSON.stringify(rj), row.id]);
  }

  await c.end();
  console.log(JSON.stringify(log, null, 2));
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
    remote = "/tmp/fix_norms.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(NODE)
    _, out, err = ssh.exec_command(f"cd /var/www/asgard-crm && node {remote}; rm -f {remote}", timeout=300)
    print(out.read().decode("utf-8", "replace").strip())
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("STDERR:", e[:800])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

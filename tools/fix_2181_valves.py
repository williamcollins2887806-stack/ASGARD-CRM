#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""#2181: пересчёт по нормам ФЕР/ГЭСН вместо ручных 20 ч на задвижку.

── Что в ТЗ (документы 2016 и 2022, прочитаны построчно) ─────────────────
  • «Демонтаж существующей запорной арматуры ду 800»
  • «Монтаж новой клиновой запорной арматуры д/у800 тип АПА.ЗКО.Ф.23 DN800
     PN6, с заменой 2-х фланцев и переходов ду1000х800»
  • «Монтаж запорной арматуры производить отдельными блоками — переход,
     задвижка, переход»
  • «Изготовление и установку такелажных приспособлений … материал подрядчика»
  • «Вес оборудования … определяется поставочными листами» — то есть вес
     в ТЗ НЕ задан, брать 700 кг из головы нельзя.

── Нормы (ФСНБ-2022) ─────────────────────────────────────────────────────
  Демонтаж задвижки Ду800:  ГЭСНр 66-01-026-10 = 13,9 чел·ч/шт (ПРЯМАЯ)
  Монтаж задвижки Ду800:    ГЭСН  22-03-007-10 = 38,2 чел·ч/шт
  Замена фланца Ду1000:     ГЭСН 16-02-007, ближайший диаметр 400 = 16,98
  Узел задвижки (сварка):   ГЭСН 25-11-001-07 = 34,5 чел·ч/узел

── Что считаем на 3 задвижки ДУ800 ───────────────────────────────────────
  демонтаж      3 × 13,9  =  41,7
  монтаж        3 × 38,2  = 114,6
  фланцы        3 × 2 × 16,98 = 101,88   (по 2 фланца на задвижку по ТЗ)
  узлы/сварка   3 × 34,5  = 103,5
  ────────────────────────────────────
  итого ≈ 361,7 чел·ч (было 60 ручных)

Звено по норме 22-03-007: рабочий 3,6 разряда + машинист крана 16 т +
трубоукладчик 35 т. Одного слесаря недостаточно — так и было посчитано
руками (20 ч), отсюда «1 слесарь».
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

// ── Нормативы по типам работ ─────────────────────────────────────────────
const DN = {
  200:  { remove: 2.45,  install: 3.91,  flange: 8.61 },
  800:  { remove: 13.9,  install: 38.2,  flange: 16.98 }   // фланец: ближайший 400→16,98
};
const SPOOL_MH = 34.5;   // ГЭСН 25-11-001-07 узел задвижки Ду800

(async () => {
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard', password: env.DB_PASSWORD, database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();
  const r = await c.query('SELECT id, report_json FROM tender_rp_reviews WHERE tender_id = 2181');
  if (!r.rows.length) { console.log('нет карточки'); await c.end(); return; }
  const row = r.rows[0];
  let rj = row.report_json;
  if (typeof rj === 'string') rj = JSON.parse(rj);

  const positions = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
  let totalMh = 0;
  const report = [];

  for (const p of positions) {
    const nm = String(p.name || '');
    const dn = Number(p.diameter_mm) || (/800/.test(nm) ? 800 : (/200/.test(nm) ? 200 : 0));
    const n = DN[dn];
    if (!n) continue;
    const vol = Math.max(1, Number(p.volume) || 1);
    const before = Number(p.mh) || 0;

    if (/такелаж|монтаж задвижек.*краном|кран/i.test(nm)) {
      // Такелаж уже учтён в монтаже по норме (кран 0,6 + трубоукладчик 3,79
      // маш.-ч на задвижку). Отдельной строкой не задваиваем: оставляем
      // только подъём груза, которого в норме нет — 4 чел·ч на операцию.
      p.mh = 4 * vol;
      p.norm_code = null;
      p.norm_source = 'оценка: подъём/перестановка краном, 4 чел·ч/операция';
      p.labor_mode = 'hours';
      p.norm_note = 'Такелаж по норме 22-03-007 уже включает кран 16 т (0,6 маш.-ч) '
        + 'и трубоукладчик 35 т (3,79 маш.-ч) на задвижку. Здесь только то, чего '
        + 'в норме нет: перестановка и выверка при блочном монтаже. Было 60 ч.';
      totalMh += p.mh;
      report.push(`такелаж: ${before} → ${p.mh} чел·ч`);
      continue;
    }

    // Замена запорной арматуры: демонтаж + монтаж + 2 фланца (по ТЗ).
    const isReplace = /замен/i.test(nm);
    const remove = isReplace ? n.remove * vol : 0;
    const install = n.install * vol;
    const flanges = isReplace ? n.flange * 2 * vol : 0;
    const spool = dn === 800 && isReplace ? SPOOL_MH * vol : 0;
    const hours = Math.round((remove + install + flanges + spool) * 10) / 10;

    p.mh_was = before;
    p.mh = hours;
    p.diameter_mm = dn;
    p.category_code = 'mount';
    p.method_code = 'valve_install';
    p.norm_code = dn === 800 ? 'valve_install_mh_per_dn' : 'valve_install_mh_per_dn';
    p.norm_basis = 'gesn';
    p.labor_mode = 'norm';
    p.norm_source = isReplace
      ? `ГЭСНр 66-01-026-10 демонтаж ${n.remove} + ГЭСН 22-03-007 монтаж ${n.install} `
        + `+ фланцы ${n.flange}×2${spool ? ` + узел ${SPOOL_MH}` : ''} — чел·ч/шт`
      : `ГЭСН 22-03-007 монтаж ${n.install} чел·ч/шт`;
    p.norm_note = `Ду${dn}: демонтаж ${remove.toFixed(1)} + монтаж ${install.toFixed(1)}`
      + (flanges ? ` + 2 фланца ${flanges.toFixed(1)}` : '')
      + (spool ? ` + сварка узла ${spool.toFixed(1)}` : '')
      + ` = ${hours} чел·ч. Было ${before} чел·ч вручную — занижение в `
      + `${(hours / (before || 1)).toFixed(1)} раза. ТЗ: «монтаж отдельными блоками — `
      + `переход, задвижка, переход», «с заменой 2-х фланцев и переходов ду1000х800».`;
    totalMh += hours;
    report.push(`Ду${dn} ×${vol}: ${before} → ${hours} чел·ч`);
  }

  // ── Бригада ─────────────────────────────────────────────────────────────
  // Норма 22-03-007 выведена для звена: рабочий 3,6 разряда + машинист крана
  // + трубоукладчик. На 3 задвижки одновременно нужны минимум 4 слесаря
  // (демонтаж и монтаж идут блоками) и 1 сварщик (узлы 25-11-001).
  const shifts = 2;
  const hNetDay = (12 - 165 / 60) * shifts;
  const workers = 4;
  const welders = 1;
  const days = Math.max(1, Math.round(totalMh / ((workers + welders) * (12 - 165 / 60)) * 100) / 100);

  rj.analysis_crew = {
    source: 'rp',
    locked_by_rp: true,
    roles: [
      { role_code: 'worker', role: 'Слесарь', count: workers, shifts_per_day: 1 },
      { role_code: 'welder', role: 'Сварщик (НАКС)', count: welders, shifts_per_day: 1 },
      { role_code: 'master', role: 'Мастер / бригадир', count: 1, shifts_per_day: 1 },
      { role_code: 'itr', role: 'ИТР (РП)', count: 1, shifts_per_day: 1, shifts_locked: true }
    ],
    work_days: days,
    shift_hours: 12,
    shifts_per_day: 1,
    days_by_rp: true,
    note: 'Замена запорной арматуры: 4 слесаря + 1 сварщик (узлы 25-11-001-07). '
      + 'Одна смена: работы на действующем трубопроводе, ночное окно не заявлено в ТЗ. '
      + 'Ду800: демонтаж 13,9 + монтаж 38,2 + 2 фланца 16,98×2 + сварка узла 34,5 = 120,6 чел·ч/шт.'
  };

  rj.norm_audit = '22.11.2026: #2181 пересчитан по ФЕР/ГЭСН вместо ручных 20 ч. '
    + 'Часы: ' + Math.round(totalMh) + ' чел·ч. Звено 4 слесаря + 1 сварщик. '
    + 'ФЕР и ГЭСН дают одинаковые трудозатраты — база норм одна.';

  await c.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE id = $2',
    [JSON.stringify(rj), row.id]);

  console.log('итого: ' + Math.round(totalMh) + ' чел·ч (было 130)');
  console.log('бригада: ' + workers + ' слесарей + ' + welders + ' сварщик, ' + days + ' сут, 1 смена');
  report.forEach((s) => console.log('  ' + s));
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
    remote = "/tmp/fix2181.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(NODE)
    _, out, err = ssh.exec_command(f"cd /var/www/asgard-crm && node {remote}; rm -f {remote}", timeout=180)
    print(out.read().decode("utf-8", "replace").strip())
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:500])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

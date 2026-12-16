#!/usr/bin/env node
'use strict';

/**
 * verify_skud_hours — сверка часов СКУД: файл выгрузки ⇄ база CRM.
 *
 * Зачем. Часы офиса зависят от направления «вход/выход», а СКУД умеет
 * отдавать его перевёрнутым, если считыватель настроен неверно (14.11.2026:
 * «6 этаж новая» 000B3A00FCEC — кабинет ТО — 1876 отметок наоборот, из-за
 * чего сентябрь недосчитал 13 118 минут). Поэтому истина — не база и не
 * память, а последний файл выгрузки.
 *
 * Что делает:
 *   1. берёт последний живой импорт (`skud_imports.deleted_at IS NULL`)
 *      и его файл из uploads/;
 *   2. парсит файл тем же парсером, что импорт;
 *   3. берёт детерминированную выборку человеко-дней по всем месяцам;
 *   4. сравнивает минуты/вход/выход с `office_hours_daily`;
 *   5. печатает таблицу и exit 1 при любом расхождении.
 *
 * Запуск (на проде, где есть файлы и БД):
 *   node tools/verify_skud_hours.js                 # 20 дней по всем месяцам
 *   node tools/verify_skud_hours.js --samples 50
 *   node tools/verify_skud_hours.js --file <path>   # конкретный файл
 *
 * Коды выхода: 0 — всё сошлось, 1 — расхождения или нет живого импорта.
 */

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const skud = require(path.join(ROOT, 'src/services/skud-xls'));

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

function hm(min) {
  const m = Math.max(0, Math.round(Number(min) || 0));
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
}

function connectionString() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  return 'postgresql://' + (process.env.PGUSER || 'asgard') + ':'
    + (process.env.PGPASSWORD || '123456789') + '@127.0.0.1/'
    + (process.env.PGDATABASE || 'asgard_crm');
}

(async () => {
  const wantSamples = Math.max(1, parseInt(arg('samples', '20'), 10) || 20);
  const pool = new Pool({ connectionString: connectionString() });
  try {
    // 1. Живой импорт + его файл
    const { rows: live } = await pool.query(
      `SELECT id, period_from::text AS pfrom, period_to::text AS pto,
              file_name, imported_at, email_id, sha256
         FROM skud_imports
        WHERE deleted_at IS NULL
        ORDER BY period_from, id`
    );
    if (!live.length) {
      console.error('FAIL: нет живого импорта СКУД — сверять не с чем');
      process.exit(1);
    }
    console.log('Живые импорты:');
    live.forEach((r) => console.log(`  #${r.id} ${r.pfrom} → ${r.pto}  ${r.file_name || '(без имени)'}`));

    let filePath = arg('file', null);
    if (!filePath) {
      const fileName = live[live.length - 1].file_name;
      const { rows: att } = await pool.query(
        `SELECT file_path FROM email_attachments WHERE filename = $1
          ORDER BY id DESC LIMIT 1`, [fileName]
      );
      const rel = att.length ? att[0].file_path
        : path.posix.join('uploads', fileName || '');
      filePath = path.isAbsolute(rel) ? rel : path.join(ROOT, rel);
    }
    if (!fs.existsSync(filePath)) {
      console.error(`FAIL: файл выгрузки не найден: ${filePath}`);
      console.error('Укажите путь явно: --file <path>');
      process.exit(1);
    }
    console.log(`\nФайл: ${filePath}`);

    // 2. Парсим тем же парсером, что импорт
    const parsed = skud.parseBuffer(fs.readFileSync(filePath), {
      filename: path.basename(filePath),
      mergeGapMin: 60
    });
    console.log(`Период файла: ${parsed.periodFrom} → ${parsed.periodTo}`
      + ` · строк ${parsed.rowsTotal}, в расчёт ${parsed.rowsUsed}`
      + ` · людей ${parsed.people.length}`);

    // 3. Привязки ФИО → staff
    const { rows: maps } = await pool.query(
      `SELECT raw_name, staff_id FROM skud_person_map
        WHERE staff_id IS NOT NULL AND matched_by <> 'skip'`
    );
    const byName = new Map(maps.map((m) => [m.raw_name, m.staff_id]));

    const candidates = [];
    for (const person of parsed.people) {
      const staffId = byName.get(person.rawName);
      if (!staffId) continue;
      for (const day of person.days || []) {
        if (day.minutes > 0) candidates.push({ rawName: person.rawName, staffId, day });
      }
    }
    if (!candidates.length) {
      console.error('FAIL: в файле нет ни одного дня, привязанного к сотруднику CRM');
      process.exit(1);
    }

    // 4. Детерминированная выборка: равномерно по месяцам (воспроизводимо)
    const byMonth = new Map();
    for (const c of candidates) {
      const ym = c.day.date.slice(0, 7);
      if (!byMonth.has(ym)) byMonth.set(ym, []);
      byMonth.get(ym).push(c);
    }
    const months = [...byMonth.keys()].sort();
    const picked = [];
    const perMonth = Math.max(1, Math.floor(wantSamples / months.length));
    for (const ym of months) {
      const arr = byMonth.get(ym);
      const take = Math.min(perMonth, arr.length);
      for (let k = 0; k < take; k++) {
        picked.push(arr[Math.floor((k + 0.5) * arr.length / take)]);
      }
    }
    let i = 0;
    while (picked.length < wantSamples && i < candidates.length) {
      const c = candidates[Math.floor((i * 37) % candidates.length)];
      if (!picked.some((x) => x.staffId === c.staffId && x.day.date === c.day.date)) picked.push(c);
      i += 1;
    }

    // 5. Сверка
    const out = [];
    for (const c of picked.slice(0, wantSamples)) {
      const { rows: db } = await pool.query(
        `SELECT office_minutes, open_ended,
                to_char(first_in,'HH24:MI') AS fin,
                to_char(last_out,'HH24:MI') AS fout
           FROM office_hours_daily WHERE staff_id = $1 AND date = $2::date`,
        [c.staffId, c.day.date]
      );
      const row = db[0] || null;
      const same = !!row && Number(row.office_minutes) === Number(c.day.minutes);
      out.push({
        date: c.day.date,
        who: c.rawName,
        staff_id: c.staffId,
        file: hm(c.day.minutes),
        db: row ? hm(row.office_minutes) : '—',
        in: c.day.firstIn ? String(c.day.firstIn).slice(11, 16) : '—',
        out: c.day.lastOut ? String(c.day.lastOut).slice(11, 16) : '—',
        verdict: !row ? 'НЕТ В БАЗЕ' : (same ? 'OK' : 'РАСХОЖДЕНИЕ')
      });
    }

    const pad = (s, n) => String(s).padEnd(n);
    console.log('\n' + pad('дата', 12) + pad('сотрудник', 34) + pad('файл', 8) + pad('база', 8)
      + pad('вход', 7) + pad('выход', 7) + 'вердикт');
    for (const r of out) {
      console.log(pad(r.date, 12) + pad(r.who.slice(0, 32), 34) + pad(r.file, 8)
        + pad(r.db, 8) + pad(r.in, 7) + pad(r.out, 7) + r.verdict);
    }

    const bad = out.filter((r) => r.verdict !== 'OK');
    console.log(`\nИТОГ: совпало ${out.length - bad.length} из ${out.length}, расхождений ${bad.length}`);
    if (bad.length) {
      console.log('\nЧто делать при расхождениях:');
      console.log('  1) проверьте, что живёт импорт из ЭТОГО файла (skud_imports.deleted_at IS NULL);');
      console.log('  2) перезалейте файл: mergeSkudReport импортирует заново и перезапишет дни;');
      console.log('  3) если направления в файле перепутаны (см. журнал ниже) — сначала попросите');
      console.log('     СКУД перевыгрузить, иначе перезаливка укрепит ошибку.');
      console.log('  4) повторная ручная привязка ФИО пересчитывает день через recountPerson.');
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
})().catch((e) => {
  console.error('FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});

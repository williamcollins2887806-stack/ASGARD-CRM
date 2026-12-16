/**
 * Сборка ведомости отпусков для бухгалтерии на РЕАЛЬНЫХ данных прода.
 * Читает tmp/staff.tsv (id, ФИО, роль) и tmp/balances-2027.json.
 * Колонка «не отгулено» пустая — её заполняет бухгалтерия.
 */
const fs = require('fs');
const path = require('path');
const docs = require('../src/services/vacation-docx');

const GROUP = {
  DIRECTOR_GEN: 'Дирекция', DIRECTOR_COMM: 'Дирекция', DIRECTOR_DEV: 'Дирекция',
  PM: 'Руководители проектов', HEAD_PM: 'Руководители проектов',
  BUH: 'Бухгалтерия', BUH_DEP: 'Бухгалтерия',
  TO: 'Тендерный отдел', HEAD_TO: 'Тендерный отдел',
  HR: 'Кадры', HR_MANAGER: 'Кадры',
  OFFICE_MANAGER: 'Офис и снабжение', PROC: 'Офис и снабжение',
  WAREHOUSE: 'Офис и снабжение', CHIEF_ENGINEER: 'Офис и снабжение',
};
const POSITION = {
  DIRECTOR_GEN: 'Генеральный директор', DIRECTOR_COMM: 'Коммерческий директор',
  DIRECTOR_DEV: 'Директор по развитию', PM: 'Руководитель проектов',
  HEAD_PM: 'Главный руководитель проектов', BUH: 'Главный бухгалтер',
  BUH_DEP: 'Бухгалтер', TO: 'Тендерный специалист',
  HEAD_TO: 'Руководитель тендерного отдела', HR: 'Специалист по кадрам',
  HR_MANAGER: 'Директор по кадрам', OFFICE_MANAGER: 'Офис-менеджер',
  PROC: 'Специалист по закупкам', WAREHOUSE: 'Кладовщик',
  CHIEF_ENGINEER: 'Главный инженер',
};

const YEAR = Number(process.argv[2] || 2027);
const raw = fs.readFileSync(path.resolve(__dirname, '../tmp/staff.utf8.tsv'), 'utf8').split(/\r?\n/).filter(Boolean);
const balRaw = fs.readFileSync(path.resolve(__dirname, '../tmp/balances.utf8.tsv'), 'utf8').split(/\r?\n/).filter(Boolean);

const balances = {};
for (const line of balRaw) {
  const [id, a, c] = line.split('|');
  balances[String(id)] = { available_days: Number(a), carry_over_days: Number(c) };
}

const employees = raw.map((line) => {
  const [id, fio, role] = line.split('|');
  return {
    // id едет в скрытой колонке: импорт сопоставляет по нему, а не по ФИО.
    employee_id: Number(id),
    fio,
    position: POSITION[role] || role || '',
    department: GROUP[role] || 'Офис',
    // Колонку заполняет бухгалтерия — намеренно пустая.
    // (В БД у части людей стоят 0/12/10, но это не проверенный остаток:
    // 0 читается как «ничего не положено», поэтому не подставляем.)
    carry_days: null,
    // Норма — реальная из БД, если заполнена; иначе 28 (ст. 115 ТК РФ).
    // Бланк с жёсткими 28 затирал индивидуальную норму при возврате.
    norm_days: (balances[String(id)] && balances[String(id)].available_days > 0)
      ? balances[String(id)].available_days : 28,
    db_carry: balances[String(id)] ? balances[String(id)].carry_over_days : null,
  };
});

(async () => {
  const buf = await docs.generateVacationBalanceXlsx({
    organization: 'ООО «Асгард-Сервис»',
    year: YEAR,
    employees,
  });
  const out = path.resolve(__dirname, `../tmp/otpuska-ostatki-${YEAR}.xlsx`);
  fs.writeFileSync(out, buf);
  console.log('rows', employees.length, 'bytes', buf.length, '→', out);
})();

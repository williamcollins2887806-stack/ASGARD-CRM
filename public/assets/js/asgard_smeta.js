(function (root) {
'use strict';

/**
 * Параметрическая смета Асгарда (шаблон как СМЕТА_СЕГЕЖСКИЙ_ЦБК_v1.xlsx).
 * Чистый recalc + compose из Auto-Estimate + Excel с формулами.
 */

const DEFAULT_PARAMS = {
  shifts_per_day: 2,
  workers_per_shift: 3,
  masters_per_shift: 1,
  work_days: 10,
  road_days: 2,
  mob_days: 4,
  trip_count: 1,
  // Длина смены в часах. Нужна для человеко-часов в техплане; на деньги не влияет.
  shift_hours: 12,
  // ── Потери времени (расчётная модель v2) ────────────────────────────────
  // Уровень B: структурные потери, которых нет в норме. Считаются отдельной
  // строкой «Непроизводственные операции», а не прячутся в коэффициенте.
  apparatus_count: 0,
  zone_count: 0,
  permit_count: 0,
  // V488: «Аппаратов с обвязкой». Формула `loss_person_shifts` умножает это
  // на hookup_h; без ключа читался undefined и часть «обвязка» всегда давала 0.
  hookup_count: 0,
  move_intra_h: 0.67,
  reloc_inter_zone_h: 4,
  permit_setup_h: 1,
  hookup_h: 1,
  // Версия расчётной формулы: 1 = старая (срок от модели), 2 = новая (MH).
  calc_formula_version: 1,
  rate_worker: 5500,
  rate_master: 7000,
  rate_itr: 10000,
  rate_road: 3000,
  // Ожидание (простой) на объекте между работами — ₽/чел·день.
  // Правило 12.11.2026: при разрыве < 25 дней бригада ждёт на объекте,
  // и это оплачивается. Отдельная ставка, НЕ rate_road: дорога — это
  // переезд, ожидание — бездействие, но обе по 3000 по факту.
  rate_wait: 3000,
  // Дни ожидания на один заезд (суммарно по всем паузам внутри заезда).
  wait_days_per_trip: 0,
  meals: 1000,
  lodging: 1250,
  siz: 15000,
  fot_tax: 0.55,
  overhead: 0.10,
  contingency: 0.05,
  consumables_pct: 0.03,
  markup: 1.5,
  material_markup: 1.25,
  // ── НДС: ставка берётся из настроек CRM ─────────────────────────────────
  // Дефолт 22 % — действующая ставка РФ (2026). НО приоритет у настройки:
  // `settings.vat_default_pct` → `globalsToCalcSettings` → params.vat.
  // Здесь стояло 0.22 и это совпадало с текущей ставкой случайно; если
  // ставка изменится, правится в настройках, а не в коде.
  vat: 0.22,
  // Налог на прибыль (25 %) — нужен, чтобы показать РП и директору ЧИСТУЮ прибыль,
  // а не только маржу. Ставка предприятия лежит в settings.income_tax_rate.
  income_tax: 0.25
};

const PARAM_LABELS = [
  { key: 'shifts_per_day', label: 'Смен в сутки', unit: 'смен', note: 'режим 24/7' },
  { key: 'shift_hours', label: 'Часов в смене', unit: 'ч', note: 'для человеко-часов' },
  { key: 'workers_per_shift', label: 'Рабочих в смене', unit: 'чел', note: 'вкл. наблюдающего/ОЗП' },
  { key: 'masters_per_shift', label: 'Мастеров в смене', unit: 'чел', note: '' },
  { key: 'work_days', label: 'Рабочих суток', unit: 'сут', note: '' },
  { key: 'road_days', label: 'Дни дороги (в одну сторону)', unit: 'дн', note: 'туда+обратно × trip_count' },
  { key: 'mob_days', label: 'Дни мобилизации/демоб.', unit: 'дн', note: 'на выезд' },
  { key: 'trip_count', label: 'Число выездов бригады', unit: 'шт', note: '' },
  // Потери B: структурные, отдельной строкой «Непроизводственные операции».
  { key: 'apparatus_count', label: 'Аппаратов (фронтов)', unit: 'шт', note: 'для переходов и нарядов' },
  { key: 'zone_count', label: 'Цехов / зон', unit: 'шт', note: 'для перевозов между цехами' },
  { key: 'permit_count', label: 'Нарядов-допусков', unit: 'шт', note: '0 = по числу аппаратов' },
  { key: 'move_intra_h', label: 'Переход между аппаратами', unit: 'ч', note: 'на переход' },
  { key: 'reloc_inter_zone_h', label: 'Перевоз между цехами', unit: 'ч', note: 'на переход' },
  { key: 'permit_setup_h', label: 'Оформление наряда', unit: 'ч/аппарат', note: '' },
  { key: 'hookup_count', label: 'Аппаратов с обвязкой', unit: 'шт', note: '0 = не учитывать' },
  { key: 'hookup_h', label: 'Подключение обвязки', unit: 'ч/аппарат', note: '' },
  { key: 'rate_worker', label: 'Ставка рабочего', unit: '₽/смена', note: '' },
  { key: 'rate_master', label: 'Ставка мастера', unit: '₽/смена', note: '' },
  { key: 'rate_itr', label: 'Ставка ИТР/РП', unit: '₽/смена', note: '' },
  { key: 'rate_road', label: 'Ставка дня дороги', unit: '₽/чел', note: '' },
  { key: 'meals', label: 'Пайковые', unit: '₽/чел·дн', note: '' },
  { key: 'lodging', label: 'Проживание', unit: '₽/чел·ночь', note: '' },
  { key: 'siz', label: 'СИЗ + спецодежда', unit: '₽/чел', note: '' },
  { key: 'fot_tax', label: 'Налог на ФОТ', unit: 'доля', note: '0.55 = 55%' },
  { key: 'overhead', label: 'Накладные расходы', unit: 'доля', note: 'от прямых' },
  { key: 'contingency', label: 'Непредвиденные', unit: 'доля', note: 'от прямых+накладных' },
  { key: 'markup', label: 'Наценка (markup)', unit: '×', note: 'к себестоимости' },
  { key: 'material_markup', label: 'Наценка на материал', unit: '×', note: 'раздельный сценарий' },
  { key: 'vat', label: 'НДС', unit: 'доля', note: '0.22 = 22%' },
  { key: 'income_tax', label: 'Налог на прибыль', unit: 'доля', note: '0.25 = 25% (для чистой прибыли)' }
];

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/* ─────────────────────────── техплан: бригада и МТР ─────────────────────────── */

/**
 * Роли бригады. `rateKey` — параметр ставки в PARAM_LABELS; если у строки
 * бригады задана своя ставка (`rate`), она главнее.
 *
 * Список фиксированный намеренно: свободный ввод роли ломает группировку в
 * ТКП и в отчёте «сколько кого». Экзотика вписывается в поле note.
 */
const CREW_ROLES = [
  { code: 'itr', label: 'ИТР (РП)', rateKey: 'rate_itr' },
  { code: 'master', label: 'Мастер / бригадир', rateKey: 'rate_master' },
  { code: 'worker', label: 'Слесарь', rateKey: 'rate_worker' },
  { code: 'welder', label: 'Сварщик (НАКС)', rateKey: 'rate_worker' },
  { code: 'insulator', label: 'Изолировщик', rateKey: 'rate_worker' },
  { code: 'assembler', label: 'Монтажник', rateKey: 'rate_worker' },
  { code: 'observer', label: 'Наблюдающий', rateKey: 'rate_worker' },
  { code: 'safety', label: 'Специалист ОТ / высота', rateKey: 'rate_itr' },
  { code: 'driver', label: 'Водитель', rateKey: 'rate_worker' },
  // Химик нужен там, где работают реагентами: промывка, пассивация,
  // нейтрализация. ПТО — на приёмке объёмов и скрытых работ.
  { code: 'chemist', label: 'Химик', rateKey: 'rate_itr' },
  { code: 'pto', label: 'ПТО / приёмка', rateKey: 'rate_itr' }
];

const CREW_ROLE_BY_CODE = CREW_ROLES.reduce((m, r) => { m[r.code] = r; return m; }, {});

/** Источники МТР: со склада (с инв. номером), закупка, аренда. */
const MTR_SOURCES = ['warehouse', 'purchase', 'rent'];

function normalizeShiftMode(v) {
  const s = String(v == null ? '' : v).trim();
  if (s === '24/7') return '24/7';
  if (s === '1' || s === '2' || s === '3') return s;
  const n = Math.round(num(s, 0));
  if (n >= 1 && n <= 3) return String(n);
  return '';
}

function normalizeCrew(crew) {
  if (!Array.isArray(crew)) return [];
  const out = [];
  crew.forEach((c, i) => {
    if (!c) return;
    // ── role_code по НАЗВАНИЮ роли (22.11.2026) ───────────────────────────
    // Здесь стояло только `c.code` и `c.roleCode`. Но снимок сметы пишет
    // состав как `{code:'crew_1', role:'Слесарь'}` — без role_code. Тогда
    // `role_code` выходил пустым, и `applyTechPlanRows` (фильтр `if (!c.role_code) return`)
    // ВЫБРАСЫВАЛ строку: смета платила 1 слесаря вместо 8, а ФОТ был
    // занижен в 8 раз (#2172: A3 = 52 чел·смены вместо 8×14×2 = 224).
    // Теперь если код неизвестен — определяем его по названию роли через
    // classifyMobileRole. Пустой код остаётся только у нераспознанных ролей.
    const rawCode = String(c.code || '').trim();
    const knownRaw = CREW_ROLE_BY_CODE[rawCode] ? rawCode : '';
    const byRoleCode = CREW_ROLE_BY_CODE[String(c.roleCode || '').trim()] ? String(c.roleCode).trim() : '';
    const byName = classifyMobileRole(String(c.role || c.name || ''));
    const code = knownRaw || byRoleCode || byName;
    const role = String(c.role || c.name || (CREW_ROLE_BY_CODE[code] && CREW_ROLE_BY_CODE[code].label) || '').trim();
    if (!role) return;
    out.push({
      code: code || ('crew_' + (i + 1)),
      role_code: CREW_ROLE_BY_CODE[code] ? code : '',
      role,
      count: Math.max(0, num(c.count, 0)),
      unit: String(c.unit || 'чел·смен'),
      shifts_per_day: num(c.shifts_per_day, 0) > 0 ? num(c.shifts_per_day) : null,
      // Смены роли заданы явно (числом или флагом) — значит это намерение,
      // и режим объекта их не перебивает. Без флага движок множил ИТР на
      // смены объекта: было 9 чел·смен, стало 18 (верификатор 10.11.2026).
      // Прибивание дефолта живёт не здесь, а в сборке сметы из анализа
      // (pm-duty.js пишет shifts_per_day: null) — это и был корень бага.
      shifts_locked: c.shifts_locked === true || num(c.shifts_locked, 0) > 0
        || num(c.shifts_per_day, 0) > 0,
      hours_per_shift: num(c.hours_per_shift, 0) > 0 ? num(c.hours_per_shift) : null,
      rate: (c.rate != null && c.rate !== '') ? num(c.rate) : null,
      source: c.source === 'hire' ? 'hire' : 'staff',
      employee_ids: Array.isArray(c.employee_ids)
        ? c.employee_ids.map((x) => parseInt(x, 10)).filter((x) => x > 0)
        : [],
      note: String(c.note || '')
    });
  });
  return out;
}

/**
 * Нормализация перечня работ из ведомости (ДВ / calc_plan.positions).
 *
 * ── Зачем это отдельный вход ────────────────────────────────────────────────
 * Движок сметы собирал себестоимость из бригады и срока: ФОТ = люди × сутки ×
 * ставка. Объём работ в деньгах не участвовал вообще, поэтому тендер на 600
 * позиций и тендер на 6 позиций при одинаковой бригаде давали одну и ту же
 * цену — «600 позиций за 10 млн». Смета обязана расти от объёма работ.
 *
 * Каждая строка ведомости несёт либо готовые трудозатраты (дни × люди), либо
 * объём с единицей и норму. Трудозатраты и есть мера объёма: чем больше работ,
 * тем больше чел·смен, и тем больше себестоимость.
 *
 * Поля строки:
 *   name, unit, volume — что и сколько делаем;
 *   people, days      — сколько людей и суток на позицию (из плана Мимира);
 *   labor_hours       — если заказчик дал готовую трудоёмкость (чел·ч);
 *   norm_code, volume_source — откуда цифра (доказательство, а не догадка).
 */
function normalizeWorks(works) {
  if (!Array.isArray(works)) return [];
  const out = [];
  works.forEach((w, i) => {
    if (!w) return;
    const name = String(w.name || w.work || w.description || '').trim();
    if (!name) return;
    const people = num(w.people, 0);
    const days = num(w.days, 0);
    const laborHours = num(w.labor_hours, 0);
    const volume = w.volume != null && w.volume !== '' ? num(w.volume) : null;
    // Без объёма, трудозатрат и людей позиция не даёт ни срока, ни денег —
    // она остаётся справочной строкой, а не молчаливым нулём в смете.
    out.push({
      id: String(w.id || ('w_' + (i + 1))),
      code: String(w.code || ('W' + (i + 1))),
      name: name.slice(0, 300),
      unit: String(w.unit || '').trim(),
      volume,
      people: people > 0 ? people : null,
      days: days > 0 ? days : null,
      labor_hours: laborHours > 0 ? laborHours : null,
      norm_code: w.norm_code ? String(w.norm_code) : null,
      volume_source: w.volume_source ? String(w.volume_source) : null,
      approved: !!w.approved
    });
  });
  return out;
}

/**
 * Блок «Перечень работ по ведомости» — секция W.
 *
 * Почему справочный блок, а не деньги: себестоимость уже считается по ролям и
 * сроку (A1–A6), где срок = люди × сутки из плана. Если добавить работы ещё и
 * отдельной строкой с ценой, объём задвоится. Здесь важны доказательность и
 * сходимость: РП и ТО видят состав работ, объём, источник объёма, людей и сутки
 * — и могут сверить, что именно этот объём превратился в этот срок и эту цену.
 */
function applyWorksRows(rows, works) {
  const list = Array.isArray(rows) ? rows.slice() : [];
  // Убираем прежний блок W: он собирается заново из актуального перечня.
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const r = list[i];
    if (r && (r.id === 'sec_w' || String(r.section) === 'W')) list.splice(i, 1);
  }
  if (!Array.isArray(works) || !works.length) return list;

  const block = [{ id: 'sec_w', kind: 'section', section: 'W', name: 'W. Перечень работ по ведомости (справочно, объём задаёт срок)' }];
  works.forEach((w) => {
    const days = num(w.days, 0);
    const people = num(w.people, 0);
    const laborHours = num(w.labor_hours, 0) || (people > 0 && days > 0 ? people * days * 8 : 0);
    const parts = [];
    if (w.volume != null) parts.push(`${w.volume} ${w.unit || ''}`.trim());
    if (people > 0 && days > 0) parts.push(`${people} чел × ${days} сут`);
    else if (laborHours > 0) parts.push(`${Math.round(laborHours)} чел·ч`);
    if (w.volume_source) parts.push(`источник: ${w.volume_source}`);
    if (w.norm_code) parts.push(`норма ${w.norm_code}`);
    if (w.labor_hours > 0 && people > 0 && days > 0) {
      parts.push(`трудоёмкость заказчика: ${Math.round(w.labor_hours)} чел·ч`);
    }
    block.push({
      id: 'w_' + w.id,
      kind: 'info',
      section: 'W',
      code: w.code,
      name: w.name,
      unit: w.unit || '',
      qty: w.volume,
      price: null,
      sum: null,
      note: parts.join(' · '),
      editable: { name: true, qty: true, note: true }
    });
  });
  return list.concat(block);
}

function normalizeMtr(mtr) {
  if (!Array.isArray(mtr)) return [];
  const out = [];
  mtr.forEach((m, i) => {
    if (!m) return;
    const name = String(m.name || m.equipment || '').trim();
    if (!name) return;
    const src = String(m.source || '').trim();
    out.push({
      code: String(m.code || '').trim() || ('mtr_' + (i + 1)),
      name,
      inventory_number: String(m.inventory_number || m.inventory_no || '').trim(),
      equipment_id: m.equipment_id != null && m.equipment_id !== '' ? parseInt(m.equipment_id, 10) || null : null,
      qty: Math.max(0, num(m.qty, 1)) || 1,
      unit: String(m.unit || 'шт'),
      source: MTR_SOURCES.includes(src) ? src : (m.equipment_id ? 'warehouse' : 'purchase'),
      purpose: String(m.purpose || '').trim(),
      price: (m.price != null && m.price !== '') ? num(m.price) : null,
      note: String(m.note || ''),
      // Доля закупки, входящая в себестоимость (блок G). Без переноса здесь
      // значение из карточки терялось, и любая закупка считалась за 100 %.
      sharePct: m.sharePct != null && m.sharePct !== '' ? m.sharePct : null,
      // Техника из агента МТР: нужна UI, чтобы отличать установку от расходника.
      is_equipment: !!m.is_equipment,
      price_confirmed: m.price_confirmed !== false
    });
  });
  return out;
}

/**
 * Срок из перечня работ — единственная формула на весь проект.
 *
 * ── Зачем ──────────────────────────────────────────────────────────────────
 * Раньше срок брался из `params.work_days`, а `works[]` ехали рядом как
 * справка: тендер на 6 позиций и на 600 при одной бригаде давали одну цену.
 * Теперь, если в работах есть трудозатраты, срок выводится ИЗ НИХ.
 *
 * Формула совпадает с `normalizeCalcPlan` (mimir-tender-stages.js), чтобы
 * план и смета не разъезжались:
 *   • crewDays = Σ ceil(people / CREW_SIZE) × days  — бригадо-сутки;
 *   • если у строки только labor_hours: ceil(labor_hours / (shift_hours × shifts));
 *   • work_days = crewDays / crews.
 *
 * Возвращает null, если трудозатрат в работах нет — тогда срок берётся из
 * параметров, как раньше. Ничего не выдумываем.
 *
 * @param {Array} works — нормализованный перечень работ
 * @param {object} opts — { crew_size, crews, shift_hours, shifts_per_day }
 * @returns {{work_days:number, crew_days:number, source:string}|null}
 */
function deriveWorkDaysFromWorks(works, opts) {
  const list = Array.isArray(works) ? works : [];
  if (!list.length) return null;
  const o = opts || {};
  const crewSize = Math.max(2, num(o.crew_size, 0) || 5);
  const shiftHours = num(o.shift_hours, 0) || 12;
  const shiftsPerDay = num(o.shifts_per_day, 0) || 1;
  const crews = Math.max(1, num(o.crews, 0) || 1);

  let crewDays = 0;
  let hasLabor = false;
  for (const w of list) {
    if (!w) continue;
    const people = num(w.people, 0);
    const days = num(w.days, 0);
    const laborHours = num(w.labor_hours, 0);
    if (days > 0 && people > 0) {
      crewDays += Math.ceil(people / crewSize) * days;
      hasLabor = true;
    } else if (days > 0) {
      // Сутки известны, людей нет: одна бригада последовательно.
      crewDays += days;
      hasLabor = true;
    } else if (laborHours > 0) {
      crewDays += Math.ceil(laborHours / (shiftHours * shiftsPerDay));
      hasLabor = true;
    }
  }
  if (!hasLabor || !(crewDays > 0)) return null;
  return {
    work_days: Math.round((crewDays / crews) * 100) / 100,
    crew_days: Math.round(crewDays * 100) / 100,
    source: 'works'
  };
}

function normalizeSchedule(schedule, params) {
  const s = (schedule && typeof schedule === 'object') ? schedule : {};
  const trips = Array.isArray(s.trips)
    ? s.trips.map((t) => ({
      from: String((t && t.from) || '').trim(),
      to: String((t && t.to) || '').trim(),
      days: Math.max(0, num(t && t.days, 0))
    })).filter((t) => t.from || t.to || t.days)
    : [];
  return {
    start_plan: normalizeIsoDate(s.start_plan) || normalizeIsoDate(params && params.start_plan) || null,
    // Срок берём и из params: модалка хранит его там (work_days), а объект
    // schedule часто пустой. Без этой подстановки график во ВСЕХ сметах
    // оказывался с work_days: null — карточка просчёта показывала «срок не
    // задан», хотя срок посчитан и лежит в params (найдено 09.11.2026).
    work_days: num(s.work_days, 0) || num(params && params.work_days, 0) || null,
    // Число бригад — делитель для вывода срока из работ. Раньше поле
    // отбрасывалось, и формула срока не могла учесть параллельные бригады.
    crews: num(s.crews, 0) || num(params && params.crews, 0) || null,
    trip_count: num(s.trip_count, 0) || num(params && params.trip_count, 0) || null,
    shift_mode: normalizeShiftMode(s.shift_mode) || normalizeShiftMode(params && params.shifts_per_day) || '',
    shift_hours: num(s.shift_hours, 0) || num(params && params.shift_hours, 0) || null,
    trips
  };
}

/** Ставка строки бригады: своя → параметр роли → ставка рабочего. */
function crewRate(c, p) {
  if (c.rate != null) return c.rate;
  const def = CREW_ROLE_BY_CODE[c.role_code];
  const key = def && def.rateKey;
  if (key && p[key] != null) return num(p[key]);
  return num(p.rate_worker);
}

/** Сколько человек в смене по техплану (для СИЗ/пайковых и подписей). */
function crewPerShift(crew, p) {
  if (!crew || !crew.length) return num(p.workers_per_shift) + num(p.masters_per_shift);
  // Сумма людей по ролям. Раньше здесь было `count × (s / shifts)`: при
  // shifts_per_day = 3 и роли с shifts_per_day = 2 получалось 6 × (2/3) = 4,
  // то есть численность «сжималась» и человеко-часы физически не могли вырасти.
  // Человек в смене — это человек в смене; режим влияет на сутки, не на людей.
  let total = 0;
  crew.forEach((c) => {
    total += num(c.count);
  });
  return total;
}

/**
 * Роль Мимира/старой сметы → код роли из CREW_ROLES.
 * Нужна, когда бригада приходит текстом («слесарь-универсал», «мастер»,
 * «сварщик НАКС»), а не структурой. Возвращает '' если роль не распознана —
 * такую строку нельзя молча записывать в «слесаря».
 */
function classifyMobileRole(rawRole) {
  const s = String(rawRole == null ? '' : rawRole).toLowerCase().replace(/ё/g, 'е');
  if (!s.trim()) return '';
  if (/наблюдающ|озп|огневой/.test(s)) return 'observer';
  if (/сварщик|накс/.test(s)) return 'welder';
  if (/изолировщ|термоизол/.test(s)) return 'insulator';
  if (/монтажник|сборщик/.test(s)) return 'assembler';
  if (/водител/.test(s)) return 'driver';
  // Химик и ПТО раньше не распознавались: роль приходила текстом, код
  // оставался пустым, и строка бригады отбрасывалась — химик работал, но в
  // ФОТ его не было. Порядок важен: «ПТО / приёмка» не должна падать в
  // worker, поэтому проверки стоят ДО /слесар|рабоч/.
  if (/химик|реагент|дозиметр/.test(s)) return 'chemist';
  if (/пто|при[её]мк|скрытых работ/.test(s)) return 'pto';
  if (/охрана труда|высот|промбезопасн|промышленн|специалист по от/.test(s)) return 'safety';
  if (/мастер|бригадир|прораб|начальник участка/.test(s)) return 'master';
  if (/итр|инженер|менеджер|руководител/.test(s)) return 'itr';
  if (/слесар|рабоч|исполнит|универсал|оператор|чистильщик/.test(s)) return 'worker';
  return '';
}

/**
 * Короткая сводка техплана для карточек и ТКП: только факты.
 * Возвращает null, если техплана нет — вызывающая сторона решает, что показать.
 */
function describeTechPlan(est) {
  const src = est || {};
  const crew = Array.isArray(src.crew) ? src.crew : [];
  const mtr = Array.isArray(src.mtr) ? src.mtr : [];
  const sch = (src.schedule && typeof src.schedule === 'object') ? src.schedule : {};
  const totals = src.totals || {};
  if (!crew.length && !mtr.length && !sch.work_days) return null;

  const byRole = {};
  crew.forEach((c) => {
    const key = c.role || 'Прочее';
    byRole[key] = (byRole[key] || 0) + num(c.count);
  });

  return {
    work_days: sch.work_days != null ? num(sch.work_days) : null,
    trip_count: sch.trip_count != null ? num(sch.trip_count) : null,
    // Разбивка по заездам: даты и дни каждого выезда. Просчёт показывает её
    // рядом с дорогой/проживанием, чтобы было видно, за что умножено.
    trips: Array.isArray(sch.trips) ? sch.trips : [],
    shift_mode: sch.shift_mode || '',
    shift_hours: sch.shift_hours != null ? num(sch.shift_hours) : null,
    start_plan: sch.start_plan || null,
    man_hours: totals.man_hours != null ? num(totals.man_hours) : null,
    headcount: crew.reduce((s, c) => s + num(c.count), 0),
    roles: Object.keys(byRole).map((role) => ({ role, count: byRole[role] })),
    mtr_count: mtr.length,
    mtr_warehouse: mtr.filter((m) => m.source === 'warehouse').length,
    mtr_purchase: mtr.filter((m) => m.source === 'purchase').length,
    mtr_rent: mtr.filter((m) => m.source === 'rent').length,
    crew,
    mtr
  };
}

/**
 * Разложить техплан по строкам сметы.
 *
 * Правила:
 *  - бригада закрывает строки A1–A6: если в crew[] есть роль из CREW_ROLES,
 *    строка получает количество из техплана (count × смены × сутки) и свою ставку;
 *  - дополнительные роли (сварщик, изолировщик, монтажник, наблюдающий, водитель)
 *    добавляются отдельными строками секции A сразу после A3 — их не было в
 *    скелете, и раньше они либо терялись, либо прятались в «Рабочий»;
 *  - секция F пересобирается из mtr[] (перечень оборудования, справочно).
 *
 * Совместимость: пустой crew[] → строки A остаются на qtyExpr (старый расчёт),
 * пустой mtr[] → секция F остаётся как была (шаблонная строка F1).
 */
function applyTechPlanRows(rows, crew, mtr, p) {
  const list = Array.isArray(rows) ? rows.slice() : [];
  const hasCrew = Array.isArray(crew) && crew.length > 0;
  const hasMtr = Array.isArray(mtr) && mtr.length > 0;
  // МТР удалили: строки, созданные из МТР, нельзя оставлять в себестоимости.
  // Убираем только их (tech_from === 'mtr'), шаблонные строки не трогаем.
  if (!hasMtr) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const r = list[i];
      if (r && r.tech_from === 'mtr') list.splice(i, 1);
    }
  }
  if (!hasCrew && !hasMtr) return list;

  const shifts = num(p.shifts_per_day) || 1;
  const days = num(p.work_days);

  // ── Заезды с составом (19.11.2026) ──────────────────────────────────────
  // Если план передал `visits_work[].crew`, ФОТ считается по ФАКТИЧЕСКИМ
  // суткам каждого заезда:
  //     чел·смены роли = Σ по заездам (люди роли в заезде × сутки заезда)
  //
  // Почему это нужно. На тендере 2138 (169 201 чел·ч, 12 заездов) старая
  // формула `count × work_days` давала 7 650 чел·смен при потребности
  // 18 310 — ФОТ был занижен на 58%. Причина: одна общая бригада × весь
  // срок не описывает пик. В декабре нужно 265 человек за 31 сутки, а в
  // марте — 9 за 61. «Общая бригада» не может быть и 9, и 265.
  const visitsWithCrew = Array.isArray(p.visits_work)
    ? p.visits_work.filter((v) => v && Array.isArray(v.crew) && v.crew.length)
    : [];
  const hasVisitCrew = visitsWithCrew.length > 0;
  // Сколько чел·смен роли по всем заездам (с учётом смен роли).
  const visitShiftsByRole = {};
  if (hasVisitCrew) {
    visitsWithCrew.forEach((v) => {
      const vDays = num(v.work_days, 0) || 0;
      if (!(vDays > 0)) return;
      v.crew.forEach((c) => {
        const code = String(c.role_code || '').toLowerCase();
        if (!code) return;
        const roleShifts = (c.shifts_locked && num(c.shifts_per_day) > 0)
          ? num(c.shifts_per_day)
          : shifts;
        const add = num(c.count) * vDays * roleShifts;
        visitShiftsByRole[code] = (visitShiftsByRole[code] || 0) + add;
      });
    });
  }

  if (hasCrew) {
    const byRole = {};
    crew.forEach((c) => {
      if (!c.role_code) return;
      // Одна роль может прийти несколькими строками (по бригадам). Суммируем
      // людей, иначе «2 бригады по 4 слесаря» превращались в одну бригаду 4.
      if (byRole[c.role_code]) {
        byRole[c.role_code] = {
          ...byRole[c.role_code],
          count: num(byRole[c.role_code].count) + num(c.count),
          shifts_per_day: byRole[c.role_code].shifts_per_day || c.shifts_per_day
        };
      } else {
        byRole[c.role_code] = Object.assign({}, c);
      }
    });

    // ── Уборка осиротевших строк ролей ──────────────────────────────────────
    // Строки A3.x создаются для дополнительных ролей, но никогда не удалялись:
    // если РП убирал химика из бригады, строка с его деньгами оставалась в
    // себестоимости. Проверено: cost до и после удаления химика совпадал.
    // Чистим только строки, созданные из crew[] (tech_from='crew').
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const r = list[i];
      if (!r || r.kind !== 'line' || String(r.section) !== 'A') continue;
      if (r.tech_from !== 'crew' || !r.crewRole) continue;
      if (byRole[r.crewRole]) continue;
      list.splice(i, 1);
    }

    // Режим из шапки техплана. Правка «Смен в сутки» должна доезжать до строк A,
    // даже если в crew[] лежит старое значение: пока РП не задал смены роли ЯВНО
    // (флаг shifts_locked), действует режим объекта.
    const headerShifts = num(p.shifts_per_day) || 1;

    // A1–A4: подставить количество и ставку из техплана.
    list.forEach((r) => {
      if (!r || r.kind !== 'line' || String(r.section) !== 'A') return;
      const roleCode = r.crewRole || (String(r.code) === 'A1' ? 'itr'
        : String(r.code) === 'A2' ? 'master'
          : String(r.code) === 'A3' ? 'worker'
            : String(r.code) === 'A4' ? 'safety' : '');
      if (!roleCode) return;
      const c = byRole[roleCode];
      if (!c) return;
      // Явно заданные смены роли уважаем; иначе режим объекта (см. выше).
      const roleShifts = (c.shifts_locked && num(c.shifts_per_day) > 0)
        ? num(c.shifts_per_day)
        : headerShifts;
      // ── По заездам, если пришли составы заездов (19.11.2026) ──────────
      // Σ(люди роли в заезде × сутки заезда). Иначе прежняя формула.
      const qty = (hasVisitCrew && visitShiftsByRole[roleCode] > 0)
        ? visitShiftsByRole[roleCode]
        : num(c.count) * days * roleShifts;
      r.qty = Math.round(qty * 1000) / 1000;
      r.price = crewRate(c, p);
      r.override = true;
      r.tech_from = 'crew';
      r.note = c.note || r.note || '';
      if (hasVisitCrew && visitShiftsByRole[roleCode] > 0) {
        r.note = 'по заездам: ' + visitsWithCrew.length + ' шт';
      }
      if (c.count > 0) r.name = c.role || r.name;
    });

    // Дополнительные роли — новыми строками после A3.
    const extra = crew.filter((c) => c.role_code
      && ['welder', 'insulator', 'assembler', 'observer', 'driver', 'chemist', 'pto'].includes(c.role_code));
    if (extra.length) {
      const present = new Set(list.map((r) => r && r.crewRole).filter(Boolean));
      const a3Idx = list.findIndex((r) => r && String(r.code) === 'A3');
      const insertAt = a3Idx >= 0 ? a3Idx + 1 : list.findIndex((r) => r && String(r.section) === 'A');
      const fresh = [];
      // Одна строка на роль, даже если бригад несколько.
      const byExtra = {};
      extra.forEach((c) => {
        if (!byExtra[c.role_code]) byExtra[c.role_code] = Object.assign({}, c, { count: 0 });
        byExtra[c.role_code].count += num(c.count);
        if (c.shifts_locked && num(c.shifts_per_day) > 0) {
          byExtra[c.role_code].shifts_locked = true;
          byExtra[c.role_code].shifts_per_day = num(c.shifts_per_day);
        }
      });
      Object.values(byExtra).forEach((c, i) => {
        if (present.has(c.role_code)) return;
        const roleShifts = (c.shifts_locked && num(c.shifts_per_day) > 0) ? num(c.shifts_per_day) : headerShifts;
        fresh.push({
          id: 'a_crew_' + c.role_code,
          kind: 'line',
          section: 'A',
          code: 'A3.' + (i + 1),
          name: c.role,
          unit: 'чел·смен',
          qty: Math.round(num(c.count) * days * roleShifts * 1000) / 1000,
          price: crewRate(c, p),
          override: true,
          tech_from: 'crew',
          crewRole: c.role_code,
          note: c.note || '',
          editable: { qty: true, price: true, name: true }
        });
      });
      const at = insertAt >= 0 ? insertAt : list.length;
      list.splice(at, 0, ...fresh);
    }
  }

  if (hasMtr) {
    // Убрать прежние строки перечня (в т.ч. шаблонную F1) и собрать из mtr.
    // Раньше ВСЁ уходило в F как kind:'info', то есть справочно, вне сумм:
    // закупка не попадала ни в один денежный блок, и МТР не влиял на
    // себестоимость. Теперь по источнику:
    //   warehouse → F (наше, цена 0, справочно — в суммы не идёт)
    //   purchase  → G (закупка, доля sharePct входит в себестоимость)
    //   rent      → H (аренда, посменная)
    //
    // Чистим по tech_from === 'mtr' ВО ВСЕХ разделах: строки МТР теперь живут
    // не только в F. Иначе повторное применение (правка МТР → пересчёт)
    // дублировало закупку и удваивало себестоимость.
    // Плюс, как и раньше, убираем все строки F (включая шаблонную F1):
    // раздел целиком пересобирается из mtr.
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const r = list[i];
      if (!r) continue;
      if (r.tech_from === 'mtr') { list.splice(i, 1); continue; }
      if (String(r.section) === 'F' && (r.kind === 'info' || r.kind === 'line')) list.splice(i, 1);
    }
    const secFIdx = list.findIndex((r) => r && r.kind === 'section' && String(r.section) === 'F');

    const own = [];      // склад — наше
    const purchase = []; // закупка
    const rent = [];     // аренда
    const consumables = []; // материалы и СИЗ (раздел E)

    mtr.forEach((m, i) => {
      const src = String(m.source || '').toLowerCase();
      // ── Тип ресурса (18.11.2026, требование РП) ─────────────────────────
      // «МТР это оборудование, а вода и ветошь — не МТР». Оборудование идёт
      // в закупку (G) и аренду (H), материалы — в расходы, СИЗ — отдельной
      // строкой. Раньше всё валилось по одному признаку `source`, и
      // перчатки с ветошью считались «закупкой оборудования».
      const kindRaw = String(m.kind || '').toLowerCase();
      const resKind = ['equipment', 'consumable', 'ppe'].includes(kindRaw) ? kindRaw
        : (/перчатк|каск|респиратор|очки|привяз|костюм|дасв|газоанализатор|спецодежд/i.test(String(m.name || ''))
          ? 'ppe'
          : (/ветошь|вода|кислот|щёлоч|щелоч|ингибитор|нейтрализатор|абразив|купершлак|электрод|сопло|моющ/i.test(String(m.name || ''))
            ? 'consumable' : 'equipment'));
      const row = {
        id: 'f_mtr_' + (m.code || i),
        kind: 'info',
        section: 'F',
        code: 'F' + (i + 1),
        name: m.name,
        unit: m.unit || 'шт',
        // ── Количество не выдумываем (18.11.2026) ────────────────────────
        // Было `num(m.qty) || 1`: строка без количества получала единицу,
        // и «1 кг кислоты» при реальных 142 кг выглядела как расчёт.
        // Теперь 0 — честный пробел: сумма по строке не считается, и РП
        // видит, что количество надо вписать (D-… «МТР: qty = null»).
        qty: num(m.qty) > 0 ? num(m.qty) : 0,
        qty_known: Number(m.qty) > 0,
        price: m.price != null ? m.price : 0,
        price_confirmed: m.price_confirmed === true,
        price_source: m.price_source || null,
        inventory_number: m.inventory_number || '',
        equipment_id: m.equipment_id || null,
        mtr_source: m.source,
        resource_kind: resKind,
        note: m.purpose || m.note || '',
        tech_from: 'mtr',
        is_equipment: !!m.is_equipment,
        editable: { qty: true, price: true, name: true, note: true }
      };
      // Материалы и СИЗ — НЕ оборудование: даже «закупка» у них идёт
      // в материалы, а не в раздел закупки техники.
      //
      // ── Раздел E, а не F (дефект 27.11.2026, тендер 2217) ────────────────
      // Здесь стояло `section: 'F'`, но `materials = sumSectionLines('E')`:
      // F не суммируется ни в одном итоге (это «справочный перечень»).
      // Из-за этого реагенты, СИЗ и расходники считались нулём — на 2217
      // это 1,15 млн ₽ мимо себестоимости (моющее средство, лаборатория,
      // ёмкости, СИЗ). Ставим E: он идёт в материалы и в прямые затраты.
      if (resKind === 'consumable' || resKind === 'ppe') {
        consumables.push(Object.assign({}, row, { kind: 'line', section: 'E', is_equipment: false }));
        return;
      }
      if (src === 'warehouse') {
        // Своё: цена = 0, чтобы не удваивать себестоимость. Если РП вписал
        // цену вручную — это его решение, sum пойдёт в амортизацию/расход.
        own.push(row);
      } else if (src === 'rent') {
        rent.push(Object.assign({}, row, {
          id: 'h_mtr_' + (m.code || i),
          section: 'H',
          kind: 'line',
          code: (rent.length + 1),
          sharePct: m.sharePct != null ? m.sharePct : 1,
          editable: { qty: true, price: true, name: true, note: true, sharePct: true }
        }));
      } else {
        purchase.push(Object.assign({}, row, {
          id: 'g_mtr_' + (m.code || i),
          section: 'G',
          kind: 'line',
          code: 'G' + (purchase.length + 2),
          // Доля закупки, входящая в себестоимость: по умолчанию 100 %.
          // РП в просчёте ставит свою долю ПО КАЖДОЙ позиции.
          sharePct: m.sharePct != null ? m.sharePct : 1,
          // ── Что это за 100 % (канон D-174, 18.11.2026) ────────────────
          // `capex_in_cost_pct` в справочнике пуст у всех 13 норм, значит
          // в себестоимость идёт ПОЛНАЯ цена покупки, а не амортизация.
          // РП видел цену АВД 4 млн и мог принять её за амортизацию —
          // в смете она идёт целиком.
          note: (Number(m.sharePct) > 0 && Number(m.sharePct) < 1)
            ? (row.note || '') + (row.note ? ' · ' : '') + 'доля закупки ' + Math.round(Number(m.sharePct) * 100) + ' %'
            : (row.note || '') + (row.note ? ' · ' : '') + 'оборудование 1:1, амортизация не выделена',
          editable: { qty: true, price: true, name: true, note: true, sharePct: true }
        }));
      }
    });

    // F: сначала своё (справочно), затем сама закупка как справка о потребности,
    // но уже БЕЗ влияния на суммы — денежная строка закупки живёт в G.
    const fRows = own.concat(purchase.map((r) => Object.assign({}, r, {
      id: 'f_ref_' + r.id,
      kind: 'info',
      section: 'F',
      mtr_ref_to: r.id
    })));
    if (secFIdx >= 0) list.splice(secFIdx + 1, 0, ...fRows);
    else list.push(...fRows);

    // G: после заголовка секции G.
    if (purchase.length) {
      const secGIdx = list.findIndex((r) => r && r.kind === 'section' && String(r.section) === 'G');
      if (secGIdx >= 0) list.splice(secGIdx + 1, 0, ...purchase);
      else list.push(...purchase);
    }
    // H: после заголовка секции H.
    if (rent.length) {
      const secHIdx = list.findIndex((r) => r && r.kind === 'section' && String(r.section) === 'H');
      if (secHIdx >= 0) list.splice(secHIdx + 1, 0, ...rent);
      else list.push(...rent);
    }
    // E: материалы и СИЗ — в денежный раздел «Материалы и реагенты».
    // Отдельной веткой, потому что раньше их клали в F (справочно) и они
    // не попадали в себестоимость (дефект 27.11.2026).
    if (consumables.length) {
      const secEIdx = list.findIndex((r) => r && r.kind === 'section' && String(r.section) === 'E');
      if (secEIdx >= 0) list.splice(secEIdx + 1, 0, ...consumables);
      else list.push(...consumables);
    }
  }

  return list;
}

function ratio(v, fallback) {
  const n = num(v, fallback);
  // 55 → 0.55; 1.5 остаётся 1.5; 0.55 остаётся
  if (n > 3 && n <= 100) return n / 100;
  return n;
}

/** Доля закупки, входящая в себестоимость: 30 → 0.3, 0.3 → 0.3, пусто → 1, 0 → 0. */
function normalizeSharePct(v) {
  if (v == null || v === '') return 1;
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  if (n <= 0) return 0;
  const frac = n > 1 ? n / 100 : n;
  return Math.min(1, frac);
}

/** YYYY-MM-DD или null. Принимает ISO-таймстемпы и dd.mm.yyyy (старые карточки/письма). */
function normalizeIsoDate(v) {
  const s = String(v == null ? '' : v).trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const ru = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s);
  if (ru) return `${ru[3]}-${ru[2].padStart(2, '0')}-${ru[1].padStart(2, '0')}`;
  return null;
}

function addDaysIso(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  if (!Number.isFinite(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + num(days, 0));
  return d.toISOString().slice(0, 10);
}

function mergeParams(input) {
  const p = { ...DEFAULT_PARAMS, ...(input || {}) };
  for (const k of Object.keys(DEFAULT_PARAMS)) {
    if (p[k] == null || p[k] === '') p[k] = DEFAULT_PARAMS[k];
    else p[k] = num(p[k], DEFAULT_PARAMS[k]);
  }
  p.fot_tax = ratio(p.fot_tax, DEFAULT_PARAMS.fot_tax);
  p.overhead = ratio(p.overhead, DEFAULT_PARAMS.overhead);
  p.contingency = ratio(p.contingency, DEFAULT_PARAMS.contingency);
  p.consumables_pct = ratio(p.consumables_pct, DEFAULT_PARAMS.consumables_pct);
  // ── НДС: `vat` (доля) или `vat_pct` (проценты) — оба варианта ──────────
  // Вызывающий код (globalsToCalcSettings, настройки компании, UI) отдаёт
  // ставку в ПРОЦЕНТАХ под именем `vat_pct`. Движок читал только `vat`
  // (0…1), не находил его и брал DEFAULT_PARAMS.vat — то есть настройка
  // НДС не влияла НИ НА ЧТО. На #2164 это дало 20 % вместо 22 % из настроек.
  //
  // Теперь: если пришёл `vat_pct` и `vat` не задан — переводим проценты в
  // долю. Порог 1: ставка 22 % = 0.22, а не «22 доли».
  if ((p.vat == null || p.vat === '') && Number(p.vat_pct) > 0) {
    const pct = Number(p.vat_pct);
    p.vat = pct > 1 ? pct / 100 : pct;
  }
  p.vat = ratio(p.vat, DEFAULT_PARAMS.vat);
  p.income_tax = ratio(p.income_tax, DEFAULT_PARAMS.income_tax);
  if (p.markup > 10) p.markup = p.markup / 100 + 1; // 50% → 1.5
  return p;
}

function evalQtyExpr(expr, p) {
  if (!expr) return null;
  const crew = num(p.workers_per_shift) + num(p.masters_per_shift);
  const trips = num(p.trip_count) || 1;
  const workPerTrip = num(p.work_days) / trips;

  /**
   * Люд-дни и число людей ПО ЗАЕЗДАМ, если план их передал.
   *
   * Раньше смета считала `crew × trips`: на КАЖДЫЙ выезд «ехали» все
   * (например 30 человек), даже если в заезде 5 позиций. Дорога, проживание,
   * пайковые и ожидание раздувались кратно (дефект 12.11.2026).
   *
   * Теперь план отдаёт `visits_work[].people` — сколько человек реально едет
   * в каждый заезд. Считаем по ним:
   *   visitPersonDays  — Σ(люди × трудосутки) = люд-дни работы на объекте;
   *   visitTripPeople  — Σ(люди) = сколько всего поездок туда-обратно.
   *
   * Если разреза нет (ручной расчёт, старая смета) — падаем на прежнюю
   * формулу `crew × trips`, чтобы ничего не сломать.
   */
  const visitPeople = Array.isArray(p.visits_work)
    ? p.visits_work.filter((v) => v && Number(v.people) > 0)
    : [];
  const hasVisitPeople = visitPeople.length > 0;
  const visitPersonDays = hasVisitPeople
    ? visitPeople.reduce((s, v) => s + Number(v.people) * (Number(v.work_days) || 0), 0)
    : null;
  const visitTripPeople = hasVisitPeople
    ? visitPeople.reduce((s, v) => s + Number(v.people), 0)
    : null;

  const map = {
    work_days: num(p.work_days),
    shifts: num(p.shifts_per_day),
    workers: num(p.workers_per_shift),
    masters: num(p.masters_per_shift),
    road_days: num(p.road_days),
    mob_days: num(p.mob_days),
    trip_count: trips,
    crew,
    headcount_shift: crew,
    itr_days: num(p.work_days),
    master_shifts: num(p.work_days) * num(p.shifts_per_day) * num(p.masters_per_shift),
    worker_shifts: num(p.work_days) * num(p.shifts_per_day) * num(p.workers_per_shift),
    // (раб+мастер)×смен×дорога×2×выезды — либо по людям заездов, если план их дал.
    road_person_days: visitTripPeople != null
      ? visitTripPeople * num(p.shifts_per_day) * num(p.road_days) * 2
      : crew * num(p.shifts_per_day) * num(p.road_days) * 2 * trips,
    // СИЗ: люди на проект ≈ бригада×смен + ИТР
    siz_people: crew * num(p.shifts_per_day) + 1,
    // Пайковые: люд-дни × выезды; сут = work/trip + road×2 + mob.
    // Если план передал людей по заездам — берём их люд-дни, а не crew × trips.
    meal_person_days: hasVisitPeople
      ? visitPersonDays
        + (visitTripPeople * num(p.shifts_per_day) + trips)
          * (num(p.road_days) * 2 + num(p.mob_days))
      : (crew * num(p.shifts_per_day) + 1) * (workPerTrip + num(p.road_days) * 2 + num(p.mob_days)) * trips,
    // Проживание: люд-ночи = работа + мобилизация, по людям каждого заезда.
    lodging_nights: hasVisitPeople
      ? visitPersonDays + (visitTripPeople * num(p.shifts_per_day) + trips) * num(p.mob_days)
      : crew * num(p.shifts_per_day) * (workPerTrip + num(p.mob_days)) * trips,
    // Ожидание на объекте: чел·дни простоя ВСЕЙ бригады.
    //
    // Считается так: люди (бригада × смены + ИТР) × дни ожидания на заезд ×
    // выезды. Дни ожидания приходят из графика заездов — это суммарные паузы
    // между работами внутри одного заезда (при разрыве < 25 дней бригада
    // остаётся на объекте, правило 12.11.2026).
    //
    // Если ожидания нет — 0, и строка C3 не влияет на сумму (цена 0 не мешает,
    // но лучше не показывать пустую строку: см. фильтр пустых).
    wait_person_days: hasVisitPeople
      ? (visitTripPeople * num(p.shifts_per_day) + trips) * num(p.wait_days_per_trip)
      : (crew * num(p.shifts_per_day) + 1) * num(p.wait_days_per_trip) * trips,
    // Потери B в чел·сменах: часы × люди / производительных часов в смене.
    // Наценка на них не начисляется отдельно — это труд, ставка рабочего.
    loss_person_shifts: (() => {
      const apparatus = num(p.apparatus_count);
      const zones = num(p.zone_count);
      const posts = Math.max(1, num(p.crews) || 1);
      const permits = num(p.permit_count) > 0 ? num(p.permit_count) : apparatus;
      const moves = apparatus > 0 ? Math.max(0, apparatus - posts) : 0;
      const relocs = zones > 0 ? Math.max(0, zones - posts) : 0;
      const hours = moves * num(p.move_intra_h)
        + relocs * num(p.reloc_inter_zone_h)
        + permits * num(p.permit_setup_h)
        + num(p.hookup_count) * num(p.hookup_h);
      // ЧАСЫ ПЕРЕВОДИМ В ЧЕЛ·СМЕНЫ по ПРОИЗВОДИТЕЛЬНЫМ часам, а не по длине
      // смены. Раньше здесь стояло shift_hours (12), поэтому 165 минут
      // внутрисменных потерь молча не учитывались и потери B занижались
      // на 23 % (12 против 9,25). Та же формула, что в time-budget.
      // Если тип нормы gross — потери A уже внутри, значит h_net = shift_hours.
      // ВАЖНО: эта функция уезжает в браузер через зеркало asgard_smeta.js,
      // поэтому require здесь ставить нельзя — считаем h_net локально.
      // 165 мин = обед 60 + перекуры 30 + ПЗР 30 + передача 15 + наряд 30
      // (DEFAULTS в time-budget.js).
      const shiftH = num(p.shift_hours) || 12;
      const basis = String(p.norm_basis || 'net_productive');
      const applyInShift = basis !== 'gross_12h' && basis !== 'gross_calendar';
      const hNet = applyInShift ? Math.max(1, shiftH - 165 / 60) : shiftH;
      return Math.round((hours * crew) / hNet * 100) / 100;
    })()
  };
  if (Object.prototype.hasOwnProperty.call(map, expr)) return map[expr];
  // Простые выражения a*b*c
  try {
    const safe = String(expr).replace(/[^a-z0-9_.*+\-/() ]/gi, '');
    // eslint-disable-next-line no-new-func
    const fn = new Function('m', `with(m){ return (${safe}); }`);
    const v = fn(map);
    return Number.isFinite(v) ? v : null;
  } catch (_) {
    return null;
  }
}

function evalPriceExpr(expr, p) {
  if (!expr) return null;
  const map = {
    rate_itr: num(p.rate_itr),
    rate_master: num(p.rate_master),
    rate_worker: num(p.rate_worker),
    rate_road: num(p.rate_road),
    rate_wait: num(p.rate_wait),
    meals: num(p.meals),
    lodging: num(p.lodging),
    siz: num(p.siz)
  };
  if (Object.prototype.hasOwnProperty.call(map, expr)) return map[expr];
  return null;
}

function skeletonRows() {
  return [
    { id: 'sec_a', kind: 'section', section: 'A', name: 'A. Персонал' },
    { id: 'a1', kind: 'line', section: 'A', code: 'A1', name: 'ИТР (РП)', unit: 'чел·смен',
      crewRole: 'itr', qtyExpr: 'itr_days', priceExpr: 'rate_itr', editable: { qty: true, price: true, name: true } },
    { id: 'a2', kind: 'line', section: 'A', code: 'A2', name: 'Мастер', unit: 'чел·смен',
      crewRole: 'master', qtyExpr: 'master_shifts', priceExpr: 'rate_master', editable: { qty: true, price: true, name: true } },
    { id: 'a3', kind: 'line', section: 'A', code: 'A3', name: 'Рабочий (исполнитель)', unit: 'чел·смен',
      crewRole: 'worker', qtyExpr: 'worker_shifts', priceExpr: 'rate_worker', editable: { qty: true, price: true, name: true } },
    { id: 'a4', kind: 'line', section: 'A', code: 'A4', name: 'Специалист ОТ / высота', unit: 'чел·смен',
      crewRole: 'safety', qty: 0, priceExpr: 'rate_itr', editable: { qty: true, price: true, name: true } },
    { id: 'a5', kind: 'line', section: 'A', code: 'A5', name: 'Подготовка на складе', unit: 'чел·смен',
      qty: 8, priceExpr: 'rate_worker', editable: { qty: true, price: true, name: true } },
    { id: 'a6', kind: 'line', section: 'A', code: 'A6', name: 'Дни дороги', unit: 'чел·смен',
      qtyExpr: 'road_person_days', priceExpr: 'rate_road', editable: { qty: true, price: true, name: true } },
    // Потери B: наряды, переходы, обвязка, леса, приёмка. Отдельной строкой,
    // а не коэффициентом в норме — РП видит, за что платит, и может снять.
    { id: 'a7', kind: 'line', section: 'A', code: 'A7', name: 'Непроизводственные операции (наряды, переходы, обвязка)',
      unit: 'чел·смен', qtyExpr: 'loss_person_shifts', priceExpr: 'rate_worker', price: 0,
      editable: { qty: true, price: true, name: true } },
    { id: 'a_fot', kind: 'subtotal', section: 'A', code: 'A_FOT', name: 'ФОТ, итого', sumOf: 'A_lines' },
    { id: 'a_tax', kind: 'rollup', section: 'A', code: 'A_TAX', name: 'Налог / взносы на ФОТ', sumExpr: 'fot_tax' },
    { id: 'a_tot', kind: 'rollup', section: 'A', code: 'A_TOT', name: 'Персонал, итого', sumExpr: 'personnel' },

    { id: 'sec_b', kind: 'section', section: 'B', name: 'B. Текущие расходы' },
    { id: 'b1', kind: 'line', section: 'B', code: 'B1', name: 'СИЗ + спецодежда', unit: 'чел',
      qtyExpr: 'siz_people', priceExpr: 'siz', editable: { qty: true, price: true, name: true } },
    { id: 'b4', kind: 'line', section: 'B', code: 'B4', name: 'Оборудование (амортизация)', unit: 'компл',
      qty: 1, price: 0, editable: { qty: true, price: true, name: true } },
    { id: 'b5', kind: 'line', section: 'B', code: 'B5', name: 'Расходники / оснастка', unit: 'компл',
      qty: 1, price: 0, editable: { qty: true, price: true, name: true } },
    { id: 'b_tot', kind: 'subtotal', section: 'B', code: 'B_TOT', name: 'Текущие расходы, итого', sumOf: 'B_lines' },

    { id: 'sec_c', kind: 'section', section: 'C', name: 'C. Командировочные' },
    { id: 'c1', kind: 'line', section: 'C', code: 'C1', name: 'Пайковые', unit: 'чел·дн',
      qtyExpr: 'meal_person_days', priceExpr: 'meals', editable: { qty: true, price: true, name: true } },
    { id: 'c2', kind: 'line', section: 'C', code: 'C2', name: 'Проживание', unit: 'чел·ночь',
      qtyExpr: 'lodging_nights', priceExpr: 'lodging', editable: { qty: true, price: true, name: true } },
    // Ожидание (простой) между работами внутри ОДНОГО заезда.
    //
    // Правило 12.11.2026: если между работами меньше 25 дней, бригада не едет
    // домой — люди ждут на объекте. Гонять их туда-обратно дороже: дорога × 2
    // плюс мобилизация на каждый приезд. Но и простой не бесплатный: он
    // оплачивается по ставке ожидания (по умолчанию 3000 ₽/чел·день).
    //
    // Строка в разделе C (командировочные), потому что это выплата работнику
    // за время на объекте — как пайковые. Значит она входит в базу налога 55%.
    { id: 'c3', kind: 'line', section: 'C', code: 'C3', name: 'Ожидание на объекте (простой между работами)', unit: 'чел·дн',
      qtyExpr: 'wait_person_days', priceExpr: 'rate_wait', editable: { qty: true, price: true, name: true } },
    { id: 'c_tot', kind: 'subtotal', section: 'C', code: 'C_TOT', name: 'Командировочные, итого', sumOf: 'C_lines' },

    { id: 'sec_d', kind: 'section', section: 'D', name: 'D. Логистика / транспорт' },
    { id: 'd1', kind: 'line', section: 'D', code: 'D1', name: 'Доставка оборудования', unit: 'рейс',
      qty: 2, price: 0, editable: { qty: true, price: true, name: true } },
    { id: 'd2', kind: 'line', section: 'D', code: 'D2', name: 'Проезд персонала', unit: 'чел·поездка',
      qty: 0, price: 0, note: 'Маршрут — в примечании', editable: { qty: true, price: true, name: true } },
    { id: 'd3', kind: 'line', section: 'D', code: 'D3', name: 'Транспорт на объекте', unit: 'рейс',
      qty: 0, price: 0, editable: { qty: true, price: true, name: true } },
    { id: 'd_tot', kind: 'subtotal', section: 'D', code: 'D_TOT', name: 'Транспорт, итого', sumOf: 'D_lines' },

    { id: 'sec_e', kind: 'section', section: 'E', name: 'E. Материалы и реагенты' },
    { id: 'e1', kind: 'line', section: 'E', code: 'E1', name: 'Материалы / реагенты', unit: 'компл',
      qty: 0, price: 0, editable: { qty: true, price: true, name: true } },
    { id: 'e_tot', kind: 'subtotal', section: 'E', code: 'E_TOT', name: 'Материалы и реагенты, итого', sumOf: 'E_lines' },

    // F — перечень планируемого оборудования и техники: справочно, в суммы НЕ входит.
    { id: 'sec_f', kind: 'section', section: 'F', name: 'F. Планируемое оборудование и техника (перечень, справочно)' },
    { id: 'f1', kind: 'info', section: 'F', code: 'F1', name: 'АВД высокого давления', unit: 'шт',
      qty: 1, price: 0, note: 'собственное, вывозим',
      editable: { qty: true, price: true, name: true, note: true } },

    // G — закупка оборудования: в себестоимость входит долей от цены закупки, наценка не начисляется.
    { id: 'sec_g', kind: 'section', section: 'G', name: 'G. Закупка оборудования (доля входит в себестоимость)' },
    { id: 'g1', kind: 'line', section: 'G', code: 'G1', name: 'Оборудование к закупке', unit: 'компл',
      qty: 1, price: 0, sharePct: 1, note: '',
      editable: { qty: true, price: true, name: true, sharePct: true, note: true } },
    { id: 'g_tot', kind: 'subtotal', section: 'G', code: 'G_TOT', name: 'Закупка оборудования (доля в с/с), итого', sumOf: 'G_lines' },

    // H — аренда техники: 1:1, без наценки.
    { id: 'sec_h', kind: 'section', section: 'H', name: 'H. Аренда техники' },
    { id: 'h1', kind: 'line', section: 'H', code: 'H1', name: 'Аренда техники (кран, манипулятор и т.п.)', unit: 'смена',
      qty: 0, price: 0, note: '',
      editable: { qty: true, price: true, name: true, note: true } },
    { id: 'h_tot', kind: 'subtotal', section: 'H', code: 'H_TOT', name: 'Аренда техники, итого', sumOf: 'H_lines' },

    { id: 'r_equip_g', kind: 'rollup', section: 'R', code: 'R0a', name: 'Закупка оборудования (доля), в себестоимости', sumExpr: 'equipment_purchase' },
    { id: 'r_equip_h', kind: 'rollup', section: 'R', code: 'R0b', name: 'Аренда техники, в себестоимости', sumExpr: 'equipment_rental' },
    { id: 'r_equip', kind: 'rollup', section: 'R', code: 'R0', name: 'Оборудование и техника, итого (G+H)', sumExpr: 'equipment' },

    { id: 'r_direct', kind: 'rollup', section: 'R', code: 'R1', name: 'ПРЯМЫЕ ЗАТРАТЫ, ИТОГО', sumExpr: 'direct' },
    { id: 'r_oh', kind: 'rollup', section: 'R', code: 'R2', name: '+ Накладные расходы', sumExpr: 'overhead' },
    { id: 'r_cont', kind: 'rollup', section: 'R', code: 'R3', name: '+ Непредвиденные', sumExpr: 'contingency' },
    { id: 'r_cost', kind: 'rollup', section: 'R', code: 'R4', name: 'СЕБЕСТОИМОСТЬ (без НДС)', sumExpr: 'cost' },
    { id: 'r_price', kind: 'rollup', section: 'R', code: 'R5', name: 'Цена без НДС (наценка)', sumExpr: 'price_no_vat' },
    { id: 'r_vat', kind: 'rollup', section: 'R', code: 'R6', name: 'НДС', sumExpr: 'vat_amount' },
    { id: 'r_total', kind: 'rollup', section: 'R', code: 'R7', name: 'ЦЕНА ЗАКАЗЧИКУ (с НДС)', sumExpr: 'price_with_vat' },
    { id: 'r_margin', kind: 'rollup', section: 'R', code: 'R8', name: 'Маржа (цена без НДС − себестоимость)', sumExpr: 'margin_rub' },
    { id: 'r_income_tax', kind: 'rollup', section: 'R', code: 'R9', name: 'Налог на прибыль', sumExpr: 'income_tax_amount' },
    { id: 'r_net', kind: 'rollup', section: 'R', code: 'R10', name: 'ЧИСТАЯ ПРИБЫЛЬ (после налога)', sumExpr: 'net_profit' }
  ];
}

/**
 * Дозаливает в сохранённую смету строки скелета, которых в ней нет (блоки F/G/H и
 * rollup-и «Оборудование» появились 16.09.2026). Строки Мимира (c_ai_*, d_ai_*, e_ai_*)
 * и правки РП остаются на своих местах, суммы старых строк не меняются.
 * Вызывается из recalcAsgardSmeta — поэтому лечатся и модалка, и письмо, и Excel.
 */
function mergeSkeletonRows(rows) {
  const list = Array.isArray(rows) ? rows.slice() : [];
  const skeleton = skeletonRows();
  const present = new Set(list.map((r) => r && r.id));
  for (let i = 0; i < skeleton.length; i += 1) {
    const sk = skeleton[i];
    if (present.has(sk.id)) continue;
    // Вставляем перед ближайшей следующей строкой скелета, которая уже есть в смете.
    let insertAt = list.length;
    for (let j = i + 1; j < skeleton.length; j += 1) {
      const idx = list.findIndex((r) => r && r.id === skeleton[j].id);
      if (idx >= 0) { insertAt = idx; break; }
    }
    list.splice(insertAt, 0, JSON.parse(JSON.stringify(sk)));
    present.add(sk.id);
  }
  return list;
}

/**
 * Наценка на себестоимость по её величине.
 *
 * ── Шкала маржи (канон РП, 23.11.2026) ────────────────────────────────────
 * Маржа = (наценка − 1). Границы — по СЕБЕСТОИМОСТИ, не по цене
 * (иначе ступень зависела бы от самой наценки).
 *
 *    до 5 000 000 ₽       → маржа 100 % → ×2.00
 *    5–10 000 000 ₽       → маржа  70 % → ×1.70
 *    10–30 000 000 ₽      → маржа  50 % → ×1.50
 *    свыше 30 000 000 ₽   → маржа  35 % → ×1.35
 *
 * @param {number} cost — себестоимость в рублях
 * @returns {number} коэффициент наценки
 */
/**
 * Наценка 1.5 из старого дефолта против осознанного выбора.
 *
 * Старый фронт подставлял markup: 1.5 в params автоматически. Отличить это
 * от «РП решил взять 1.5» по величине нельзя, поэтому договорились о флаге:
 * модалка, где РП реально выбирает наценку, ставит markup_chosen: 1.
 *
 * @param {object} rawParams
 * @returns {boolean} true — это наследие, а не решение человека
 */
function isLegacyDefaultMarkup(rawParams) {
  const p = rawParams || {};
  if (num(p.markup_chosen, 0) > 0) return false;
  const v = num(p.markup != null ? p.markup : p.markup_multiplier, 0);
  // Авто-значения (текущая и прошлые шкалы / дефолт фронта) — не ручной
  // выбор. Без этого ступень, записанная в params прошлым recalc, залипала
  // как «явная» и не двигалась при пересечении порога себестоимости.
  return [1.35, 1.45, 1.5, 1.7, 1.75, 2.0].some((x) => Math.abs(v - x) < 0.001);
}

function tieredMarkup(cost) {
  const c = Number(cost) || 0;
  if (c <= 0) return 2.0;
  if (c < 5_000_000) return 2.0;       // маржа 100 %
  if (c < 10_000_000) return 1.7;      // маржа  70 %
  if (c < 30_000_000) return 1.5;      // маржа  50 %
  return 1.35;                         // маржа  35 %
}

/**
 * Амортизация нашего оборудования за срок работ.
 *
 * ── Зачем (найдено 22.11.2026 на 8 тендерах) ──────────────────────────────
 * У МТР с источником `warehouse` (наше оборудование) цена 0 — и это
 * ПРАВИЛЬНО для закупки: мы его не покупаем под тендер. Но тогда строка
 * B4 «Оборудование (амортизация)» оставалась нулевой, и себестоимость
 * не содержала износа: АВД, компрессор, пескоструй, эндоскоп работали
 * бесплатно. На 8 тендерах B4 = 0 при том, что в CRM 1259 единиц с ценой
 * и 2585 со сроком службы.
 *
 * Формула: месячная амортизация × доля месяца на объекте.
 *   monthly = purchase_price / useful_life_months
 *   days_on_site = work_days + дорога×2 + мобилизация   (оборудование
 *     вывезено на весь выезд, а не только на рабочие сутки)
 *   amount = Σ monthly × (days_on_site / 30) × trip_count
 *
 * Что НЕ учитываем осознанно:
 *   • `book_value` — остаточная стоимость, а не база износа. Брать её значит
 *     менять амортизацию от даты покупки, а не от цены. База — purchase_price.
 *   • salvage_value по умолчанию 0 (ликвидационная стоимость в CRM не
 *     заполнена); если заполнена — вычитаем.
 *
 * @param {object} opts — { equipment: Array, params: object, mtr: Array }
 * @returns {{amount:number, lines:Array, missing:Array}}
 */
function equipmentDepreciation(opts) {
  const o = opts || {};
  const p = o.params || {};
  const list = Array.isArray(o.equipment) ? o.equipment : [];
  const mtr = Array.isArray(o.mtr) ? o.mtr : [];
  const num2 = (v, d = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };

  // Оборудование, которое реально едет на объект: только source=warehouse.
  // Закупка (purchase) идёт в G полной ценой — её амортизировать нельзя,
  // иначе одна и та же сумма попадёт в смету дважды.
  const onSite = mtr.filter((m) => String(m && m.source) === 'warehouse');
  const byId = {};
  const byName = {};
  list.forEach((e) => {
    if (!e) return;
    if (e.id != null) byId[String(e.id)] = e;
    const n = String(e.name || '').trim().toLowerCase();
    if (n) byName[n] = e;
  });

  // ── Подбор по ключевым словам (22.11.2026) ──────────────────────────────
  // `equipment_id` в МТР почти всегда пуст: МТР заводит Мимир текстом, а
  // инвентарную карточку РП не выбирает. Без подбора вся амортизация
  // уходила в `missing`, и B4 оставалась нулевой при живом оборудовании
  // в CRM (ПРЕУС T3517EX 274 680 ₽, компрессоры, эндоскопы).
  //
  // Сопоставляем по характерным словам названия. Берём ТОЛЬКО карточки
  // с ценой и сроком службы — остальные бесполезны для износа. Если
  // подходящих несколько, берём самую дорогую: она ближе к тому, что
  // реально вывозят на объект (а не бытовой компрессор за 4 650 ₽).
  const KEYWORDS = [
    [/камат|kamat|увд|установк[а-яё]*\s+(высок|гидро)|гидродинам/i,
      /камат|kamat|высокого давлен|гидродинам|водоструйн/i],
    [/пескоструй|дробеструй|абразивоструй/i, /пескоструй|дробеструй|абразивоструй/i],
    [/эндоскоп/i, /эндоскоп/i],
    [/компрессор/i, /компрессор/i],
    [/авд\b|hammelmann/i, /высокого давлен|hammelmann/i]
  ];
  const pickByKeywords = (name) => {
    const nm = String(name || '');
    for (const [want, have] of KEYWORDS) {
      if (!want.test(nm)) continue;
      const cands = list.filter((e) => e && have.test(String(e.name || ''))
        && num2(e.purchase_price) > 0 && num2(e.useful_life_months) > 0);
      if (!cands.length) continue;
      cands.sort((a, b) => num2(b.purchase_price) - num2(a.purchase_price));
      return cands[0];
    }
    return null;
  };

  const daysOnSite = Math.max(1,
    num2(p.work_days) + num2(p.road_days) * 2 + num2(p.mob_days));
  const trips = Math.max(1, num2(p.trip_count, 1));

  const lines = [];
  const missing = [];
  let amount = 0;

  for (const m of onSite) {
    const eq = (m.equipment_id != null && byId[String(m.equipment_id)])
      || byName[String(m.name || '').trim().toLowerCase()]
      || pickByKeywords(m.name) || null;
    const qty = Math.max(0, num2(m.qty, 1)) || 1;

    if (!eq) {
      // Нет карточки в CRM — амортизацию не выдумываем, но и молчать нельзя:
      // РП должен видеть, что по этой позиции износ не посчитан.
      missing.push({ name: m.name, reason: 'нет карточки оборудования в CRM' });
      continue;
    }
    const price = num2(eq.purchase_price);
    const life = num2(eq.useful_life_months);
    if (!(price > 0) || !(life > 0)) {
      missing.push({
        name: m.name,
        reason: !(price > 0) ? 'не заполнена цена покупки' : 'не заполнен срок службы'
      });
      continue;
    }
    const salvage = num2(eq.salvage_value);
    const monthly = Math.max(0, price - salvage) / life;
    const sum = Math.round(monthly * (daysOnSite / 30) * trips * qty * 100) / 100;
    amount += sum;
    lines.push({
      name: m.name,
      qty,
      price: price,
      useful_life_months: life,
      monthly: Math.round(monthly * 100) / 100,
      days_on_site: daysOnSite,
      trips,
      amount: sum,
      note: `износ ${Math.round(monthly).toLocaleString('ru')} ₽/мес × ${daysOnSite} сут × ${trips} выезд(ов)`
    });
  }

  return { amount: Math.round(amount * 100) / 100, lines, missing };
}

/**
 * Пересчёт сметы. Мутирует копию.
 */
function recalcAsgardSmeta(estimate) {
  const est = JSON.parse(JSON.stringify(estimate || {}));
  est.template = 'asgard_v1';

  // ── Какая наценка ЗАДАНА ЯВНО ─────────────────────────────────────────────
  // Отличаем «РП задал коэффициент руками» от «подставился дефолт».
  //
  // КОРЕНЬ (найдено верификатором): модалка засевает params из DEFAULT_PARAMS,
  // где markup = 1.5. Проверка «markup != null» считала это ручным вводом, и
  // ступенчатая наценка не включалась НИКОГДА: малая смета 1.88 млн шла по
  // 1.5 вместо 1.75, теряя ~470 тыс. в цене.
  //
  // Признак «задано руками» — ЯВНОЕ присутствие ключа в params. Модалка
  // засевает DEFAULT_PARAMS целиком, поэтому её значение нельзя отличить от
  // ручного по величине. Решение: модалка НЕ должна присылать дефолтную
  // наценку (см. rp_calc_modal.js — seed больше не копирует markup).
  // Тогда любое присланное значение = ручной ввод, и его уважаем.
  const rawParams = (estimate && estimate.params) || {};
  const hasMarkupKey = rawParams.markup != null || rawParams.markup_multiplier != null;
  let explicitMarkup = num(
    (rawParams.markup != null ? rawParams.markup : rawParams.markup_multiplier), 0
  );
  // Процентную форму нормализуем ЗДЕСЬ, а не только в mergeParams: иначе
  // явная ветка обходила нормализацию и markup=50 давал ×50 (найдено
  // верификатором: цена 61.5 млн вместо 1.85 млн).
  if (explicitMarkup > 10) explicitMarkup = explicitMarkup / 100 + 1;
  // Замок: наценка уже посчитана при прошлом пересчёте — не пересчитываем,
  // иначе цена «плывёт» между карточкой и письмом.
  const lockedMarkup = num(rawParams.markup_locked, 0) > 0;
  // ── Дефолт старого кода — НЕ ручной ввод ────────────────────────────────
  // Историческая причина массовой недооценки (09.11.2026): старый фронт
  // подставлял в params дефолт `markup: 1.5`. Бэкенд видел ключ и считал это
  // выбором РП, поэтому ступень не применялась: 16 из 20 смет с
  // себестоимостью < 5 млн шли по 1.5 вместо 1.75 — недобор до 1 млн на смету.
  //
  // Важно не перепутать это с ОСОЗНАННЫМ 1.5: тест-эталон Киров Тайр задаёт
  // markup: 1.5 руками и требует именно его. Отличить можно по флагу: фронт,
  // который реально даёт РП выбрать наценку, ставит `markup_chosen: 1`.
  // Наследие старого кода такого флага не ставит — и получает ступень.
  const chosenByHuman = num(rawParams.markup_chosen, 0) > 0;
  const hasExplicit = lockedMarkup || chosenByHuman || (hasMarkupKey && explicitMarkup > 0 && !isLegacyDefaultMarkup(rawParams));

  est.params = mergeParams(est.params);
  const p = est.params;

  // ── Разрез по заездам → внутрь параметров ────────────────────────────────
  // `visits_work` приходит сверху (из плана) и описывает, сколько человек
  // едет в каждый заезд. evalQtyExpr работает только с params, поэтому
  // пробрасываем разрез туда: иначе смета снова считает crew × trips и
  // «везёт» всю бригаду в маленький заезд.
  if (Array.isArray(est.visits_work) && est.visits_work.length) {
    p.visits_work = est.visits_work.map((v) => ({
      people: Number(v && v.people) > 0 ? Number(v.people) : null,
      work_days: Number(v && v.work_days) > 0 ? Number(v.work_days) : 0,
      // ── Состав по заезду (19.11.2026) ──────────────────────────────────
      // Требование РП: «в январе нужно 2000 ч/час, в феврале 1000 —
      // людей нужно разное». Здесь приходит состав КАЖДОГО заезда;
      // из него считается ФОТ по фактическим суткам, а не по общей
      // бригаде × весь срок.
      crew: Array.isArray(v && v.crew) ? v.crew.map((c) => ({
        role_code: String((c && (c.role_code || c.code)) || '').toLowerCase(),
        count: Number(c && c.count) > 0 ? Number(c.count) : 0,
        shifts_per_day: Number(c && c.shifts_per_day) > 0 ? Number(c.shifts_per_day) : null,
        shifts_locked: !!(c && c.shifts_locked)
      })).filter((c) => c.role_code && c.count > 0) : null
    })).filter((v) => v.people != null || (Array.isArray(v.crew) && v.crew.length));
  }

  // Техплан: бригада, МТР, график. Нормализуем ДО строк — из него строятся A и F.
  est.crew = normalizeCrew(est.crew);
  // ── Состав бригады → параметры сметы ──────────────────────────────────────
  // КРИТИЧНО: строки A1–A3 считают количество как work_days × shifts ×
  // workers_per_shift, а это поле бралось из DEFAULT_PARAMS (3 слесаря,
  // 1 мастер), полностью ИГНОРИРУЯ переданный состав. На плане с 6 бригадами
  // (30 человек) в смету попадало 4 человека, и Σqty = 87 вместо PS = 1702 —
  // деньги падали в 20 раз там, где людей больше.
  //
  // Теперь состав из `crew` (единственный источник численности) переносится
  // в params, поэтому A1–A3 считаются от реальной бригады.
  (() => {
    const list = Array.isArray(est.crew) ? est.crew : [];
    if (!list.length) return;
    let masters = 0;
    let workers = 0;
    let itr = 0;
    let other = 0;
    for (const c of list) {
      const code = String(c.role_code || c.code || '').toLowerCase();
      const role = String(c.role || '').toLowerCase();
      const n = num(c.count, 0);
      if (!(n > 0)) continue;
      if (code === 'master' || /мастер|бригадир/.test(role)) masters += n;
      else if (code === 'worker' || /слесар|рабоч|исполн/.test(role)) workers += n;
      else if (code === 'itr' || /итр/.test(role)) itr += n;
      else other += n;
    }
    // ── Параметры — на ОДНУ смену (дефект 14.11.2026, тендер 2138) ────────
    // `crew[]` от плана — это состав ОДНОЙ смены: plan.headcount_shift =
    // crew_size × crews (на #2138: 5 × 24 = 120), а headcount_peak = 240 —
    // это уже ДВА состава на две смены.
    //
    // Раньше здесь стояло деление на смены «потому что crew суммарный»:
    // 24 мастера / 2 = 12. Дальше формула A2 умножает обратно на
    // shifts_per_day, и получалось 77 × 2 × 12 = 1848 чел-смен — ровно
    // столько, сколько даёт ОДНА смена (24 × 77). То есть двойной счёт
    // взаимно гасился, и смета платила за одну смену при сроке под две.
    //
    // Итог на #2138: 9 240 чел-смен против 18 310 по трудозатратам
    // (169 372 чел-ч / 9.25) — ФОТ занижен вдвое, а с ним налог, накладные
    // и цена. ТКП ушло бы заказчику с ценой ниже себестоимости работ.
    //
    // Правило: `crew[]` — это одна смена, делить не нужно. Режим объекта
    // (сколько смен идёт работа) учитывается в формулах A через
    // `shifts_per_day`, и состав второй смены считается той же формулой.
    const shifts = Math.max(1, num(est.params.shifts_per_day) || 1);
    if (masters > 0) est.params.masters_per_shift = masters;
    if (workers > 0) est.params.workers_per_shift = workers;
    // ИТР и спецроли идут отдельными строками, но их наличие фиксируем,
    // чтобы смета их не «съела» молча.
    est.crew_counts = { masters, workers, itr, other, shifts };
  })();
  est.mtr = normalizeMtr(est.mtr);
  est.schedule = normalizeSchedule(est.schedule, p);
  // Перечень работ из ведомости. Деньги идут через роли (A) и срок — работы
  // задают СРОК (люди × сутки), а не вторую себестоимость. Поэтому строки
  // ведомости справочные (kind: 'info'), в суммы не входят.
  // ── Работы из позиций ДВ, если их не передали отдельно (16.11.2026) ─────
  // `positions` — позиции ведомости с часами из нормы (`mh`). Раньше они
  // доходили до сметы, но в `works` не превращались: `mhFromWorks` оставался
  // нулём, и человеко-часы считались по составу бригады. На 2164 это дало
  // 50 570 чел·ч при плане 84 710 — занижение себестоимости на 40 %.
  //
  // Теперь: если `works` не заданы, а в `positions` есть часы — строим работы
  // с `labor_hours`. Тогда и ФОТ, и срок считаются от реальных часов.
  //
  // ── ОТКАЧЕНО 16.11.2026: ломает ФОТ ───────────────────────────────────
  // Попытка строить `works` из `positions` дала верные человеко-часы
  // (84 710 = заказчик), но ФОТ вырос до 2.46 млрд, а себестоимость — до
  // 3.4 млрд при 84 710 чел·ч. Причина: `applyWorksRows` добавляет строки
  // работ, а `personShiftsFromRows` считает смены по ВСЕМ строкам секции A,
  // и работы попали туда же. Удвоение: и состав бригады, и работы.
  //
  // Правильный путь — не подмешивать работы в `est.works`, а передавать
  // `man_hours` из плана через `params` (это уже работает в pm-duty).
  // Пока так: оставляем поведение сметы нетронутым.
  const worksArr = Array.isArray(est.works) ? est.works : [];
  const worksHaveHours = worksArr.some((w) => Number(w && w.labor_hours) > 0);
  const srcPositions = [];
  if (false && !worksHaveHours && srcPositions.length) {
    const fromPositions = srcPositions
      .filter((x) => x && String(x.name || '').trim())
      .map((x, i) => ({
        id: x.id || ('p' + (i + 1)),
        name: String(x.name).trim(),
        unit: x.unit || '',
        volume: x.volume != null ? x.volume : null,
        people: Number(x.people) > 0 ? Number(x.people) : null,
        days: Number(x.days) > 0 ? Number(x.days) : null,
        // Часы нормы — первичный факт: именно они дают Σ mh = часы заказчика.
        labor_hours: Number(x.mh) > 0 ? Number(x.mh) : null,
        norm_code: x.norm_code || (x.norm && x.norm.code) || null,
        volume_source: x.volume_source || null
      }));
    if (fromPositions.some((w) => w.labor_hours > 0)) est.works = fromPositions;
  }
  est.works = normalizeWorks(est.works);

  // ── Срок: работы главнее параметров ───────────────────────────────────────
  // Если в работах есть трудозатраты, срок выводится из них и перезаписывает
  // params/schedule. Иначе остаётся прежний срок из параметров. Расхождение
  // фиксируем в totals, чтобы РП видел подмену, а не молчаливую цифру.
  const derived = deriveWorkDaysFromWorks(est.works, {
    crew_size: num(est.schedule && est.schedule.crew_size, 0),
    crews: num((est.schedule && est.schedule.crews), 0) || num(p.crews, 0) || 1,
    shift_hours: num(p.shift_hours, 0),
    shifts_per_day: num(p.shifts_per_day, 0)
  });
  // ── Версия формулы: v2 не перезаписывает срок из работ ──────────────────
  // В v2 срок считается из MH (schedule-model: work_days = MH / (crew×C×h_net×s)).
  // Если бы deriveWorkDaysFromWorks его перезаписала, срок падал бы в C раз:
  // crewDays / crews, где crewDays = Σ days (уже без C).
  // Поэтому при formula_version = 2 срок из параметров НЕ трогаем, а только
  // сверяем и пишем конфликт.
  const formulaVersion = num(est.calc_formula_version, num(p.calc_formula_version, 1)) || 1;
  const keepParamsDays = formulaVersion >= 2 && num(p.work_days, 0) > 0;

  // ── Срок по трудозатратам и составу (22.11.2026, #2172) ─────────────────
  // Здесь срок брался из `max(p.days)` позиций (`deriveWorkDaysFromWorks`),
  // где `days` — сутки ОДНОГО звена на ОДНОЙ позиции, а не календарь
  // проекта. На #2172 это дало 26 суток при реальных 14: позиция 3388
  // трубок пересчитана на 1692 чел·ч, и при 8 слесарях × 2 смены × 9,25 ч
  // = 148 ч/сутки нужно 12 суток, а не 26.
  //
  // Правильно: если известны часы и состав — срок = часы / (исполнители ×
  // смены × производительные часы). Это то же, что `fitVerdict` показывает
  // в карточке, поэтому карточка и смета перестают спорить.
  const crewForDays = (est.crew || []).filter((c) => c && num(c.count) > 0
    && !['itr', 'master', 'safety', 'pto'].includes(String(c.role_code)));
  const execForDays = crewForDays.reduce((s, c) => s + num(c.count), 0);
  const shiftsForDays = Math.max(1, num(p.shifts_per_day) || 1);
  const shiftHForDays = Math.max(1, num(p.shift_hours) || 12);
  const lossMin = num(p.loss_min) > 0 ? num(p.loss_min) : 165;
  const hNetDay = Math.max(1, (shiftHForDays - lossMin / 60)) * shiftsForDays;
  const mhForDays = num(p.man_hours) > 0 ? num(p.man_hours)
    : (est.works || []).reduce((s, w) => s + (num(w && w.labor_hours) > 0 ? num(w.labor_hours) : 0), 0);
  const daysFromMh = (execForDays > 0 && mhForDays > 0 && hNetDay > 0)
    ? Math.max(1, Math.ceil(mhForDays / (execForDays * hNetDay)))
    : 0;

  if (derived && !keepParamsDays) {
    const prevDays = num(p.work_days, 0);
    // Часы и состав главнее суммы дней по позициям — они измеряют ту же
    // работу, но правильно: Σ days складывает последовательные звенья.
    const applied = daysFromMh > 0 ? daysFromMh : derived.work_days;
    p.work_days = applied;
    est.params.work_days = applied;
    if (est.schedule) est.schedule.work_days = applied;
    est.work_days_source = daysFromMh > 0 ? 'man_hours' : 'works';
    est.work_days_conflict = (prevDays > 0 && Math.abs(prevDays - applied) > 0.01)
      ? { params: prevDays, works: applied, applied, crew_days: derived.crew_days,
          note: daysFromMh > 0 ? `${Math.round(mhForDays)} чел·ч / (${execForDays} чел × ${Math.round(hNetDay * 100) / 100} ч/сут)` : '' }
      : null;
  } else if (derived && keepParamsDays) {
    // v2: срок задан извне (resolveSchedule). Только отмечаем расхождение.
    const prevDays = num(p.work_days, 0);
    est.work_days_source = 'params';
    est.work_days_conflict = Math.abs(prevDays - derived.work_days) > prevDays * 0.05
      ? { params: prevDays, works: derived.work_days, applied: prevDays, crew_days: derived.crew_days, note: 'срок сохранён: formula_version 2' }
      : null;
  } else {
    est.work_days_source = 'params';
    est.work_days_conflict = null;
  }

  if (!Array.isArray(est.rows) || !est.rows.length) {
    est.rows = skeletonRows();
  } else {
    est.rows = mergeSkeletonRows(est.rows);
  }
  est.rows = applyTechPlanRows(est.rows, est.crew, est.mtr, p);
  est.rows = applyWorksRows(est.rows, est.works);

  // ── Амортизация нашего оборудования → B4 (22.11.2026) ────────────────────
  // Строка B4 была декоративной: price=0 и никто её не заполнял, поэтому
  // износ АВД, компрессора, пескоструя и эндоскопа не входил в себестоимость.
  // Считаем из карточек CRM (`equipment`) за срок нахождения на объекте.
  // Если РП вписал B4 руками (override) — его значение главнее, не трогаем.
  const amort = equipmentDepreciation({
    equipment: Array.isArray(est.equipment_catalog) ? est.equipment_catalog : [],
    params: p,
    mtr: est.mtr
  });
  est.equipment_amortization = amort;
  const b4 = est.rows.find((r) => r && r.id === 'b4');
  if (b4 && !b4.override && amort.amount > 0) {
    b4.price = amort.amount;
    b4.qty = 1;
    b4.name = 'Оборудование (амортизация): ' +
      amort.lines.map((l) => l.name).slice(0, 3).join(', ') +
      (amort.lines.length > 3 ? ` +${amort.lines.length - 3}` : '');
    b4.note = amort.lines.map((l) => `${l.name}: ${Math.round(l.amount).toLocaleString('ru')} ₽`).join('; ');
  }

  // Даты работ: план начала + примерный срок → расчётное окончание (для письма/Excel/модалки).
  const meta = (est.meta && typeof est.meta === 'object') ? est.meta : {};
  meta.work_start_plan = normalizeIsoDate(meta.work_start_plan);
  const durDays = Number(meta.work_duration_days);
  meta.work_duration_days = Number.isFinite(durDays) && durDays > 0 ? Math.round(durDays) : null;
  meta.work_end_plan_calc = (meta.work_start_plan && meta.work_duration_days)
    ? addDaysIso(meta.work_start_plan, meta.work_duration_days)
    : null;
  est.meta = meta;

  const sumSectionLines = (sec) => {
    let s = 0;
    for (const r of est.rows) {
      if (r.kind !== 'line' || r.section !== sec) continue;
      s += num(r.sum);
    }
    return s;
  };

  // 1) линии
  for (const r of est.rows) {
    if (r.kind === 'info') {
      // Справочная строка перечня (блок F): в суммы не входит ни в одном контуре.
      r.qty = (r.qty == null || r.qty === '') ? null : num(r.qty);
      r.price = (r.price == null || r.price === '') ? null : num(r.price);
      r.sum = (r.qty != null && r.price != null) ? Math.round(r.qty * r.price * 100) / 100 : null;
      continue;
    }
    if (r.kind !== 'line') continue;
    if (!r.override) {
      if (r.qtyExpr) {
        const q = evalQtyExpr(r.qtyExpr, p);
        if (q != null) r.qty = Math.round(q * 1000) / 1000;
      }
      if (r.priceExpr) {
        const pr = evalPriceExpr(r.priceExpr, p);
        if (pr != null) r.price = Math.round(pr);
      }
    }
    r.qty = num(r.qty);
    r.price = num(r.price);
    // Доля в себестоимость (блок G): пусто → 1, 30 → 0.3, 0.3 → 0.3.
    if (r.sharePct != null && r.sharePct !== '') r.sharePct = normalizeSharePct(r.sharePct);
    r.sum = Math.round(r.qty * r.price * normalizeSharePct(r.sharePct) * 100) / 100;
  }

  const fot = sumSectionLines('A');
  const current = sumSectionLines('B');
  const travel = sumSectionLines('C');
  // База налога 55% = ФОТ + пайковые + ожидание.
  //
  // Пайковые и ожидание — выплаты РАБОТНИКУ за время на объекте, поэтому
  // облагаются как ФОТ (решение 12.11.2026). Проживание — компенсация
  // расходов, налогом не облагается, поэтому в базу не входит.
  const perDiemAndWait = (est.rows || []).reduce((s, r) => {
    if (r.kind !== 'line') return s;
    const id = String(r.id || '').toLowerCase();
    const code = String(r.code || '').toUpperCase();
    // C1 — пайковые, C3 — ожидание. Оба в базе налога.
    const taxable = id === 'c1' || id === 'c3' || code === 'C1' || code === 'C3';
    return taxable ? s + num(r.sum) : s;
  }, 0);
  const fotTaxBase = fot + perDiemAndWait;
  const fotTax = Math.round(fotTaxBase * p.fot_tax * 100) / 100;
  const personnel = fot + fotTax;
  const transport = sumSectionLines('D');
  const materials = sumSectionLines('E');
  // Оборудование и аренда (G+H) — в прямые затраты; наценка на них не начисляется (1:1).
  const equipmentPurchase = sumSectionLines('G');
  const equipmentRental = sumSectionLines('H');
  const equipment = equipmentPurchase + equipmentRental;
  const equipmentPlanned = (est.rows || []).reduce(
    (s, r) => (r.kind === 'info' && r.section === 'F' ? s + num(r.sum) : s), 0
  );
  // Полная цена закупки/аренды — справочно для директора (не входит в себестоимость).
  const fullSum = (sec) => {
    let s = 0;
    for (const r of est.rows) {
      if (r.kind !== 'line' || r.section !== sec) continue;
      s += num(r.qty) * num(r.price);
    }
    return Math.round(s * 100) / 100;
  };
  const equipmentPurchaseFull = fullSum('G');
  const equipmentRentalFull = fullSum('H');
  const direct = personnel + current + travel + transport + materials + equipment;
  const overhead = Math.round(direct * p.overhead * 100) / 100;
  const contingency = Math.round((direct + overhead) * p.contingency * 100) / 100;
  const cost = direct + overhead + contingency;

  // ── Динамическая наценка по себестоимости ─────────────────────────────────
  // Раньше наценка была единой (1.5). На крупных тендерах это завышает цену:
  // 50 % сверху на 30 млн даёт маржу, которую заказчик не примет, а на мелких
  // наоборот — 50 % не покрывают накладные расходы продажи.
  //
  // Пороги — общее правило расчёта (канон РП 23.11.2026):
  //   • до 5 млн       — ×2.00 (маржа 100 %);
  //   • 5–10 млн       — ×1.70 (маржа  70 %);
  //   • 10–30 млн      — ×1.50 (маржа  50 %);
  //   • свыше 30 млн   — ×1.35 (маржа  35 %).
  //
  // ЯВНАЯ настройка имеет приоритет: если в params передан `markup` или
  // `markup_multiplier`, коэффициент задан руками (РП или тест) и ступень
  // не применяется. Иначе расчёт молча перебивал бы ручной ввод.
  const effectiveMarkup = hasExplicit ? explicitMarkup : tieredMarkup(cost);
  const pM = { ...p, markup: effectiveMarkup };
  // Фиксируем фактическую наценку в params + ставим замок. Без этого каждый
  // пересчёт сохранённой сметы заново решал бы ступень и цена «плыла»
  // (найдено верификатором: расхождение 307 548 ₽ между карточкой и письмом).
  est.params.markup = effectiveMarkup;
  // Замок ставим ТОЛЬКО когда наценку выбрал человек. Для ступени замка нет:
  // иначе дефолт застывает и при изменении себестоимости ступень не пересчитать.
  if (hasExplicit) est.params.markup_locked = 1;
  const priceNoVat = Math.round(
    (materials * pM.material_markup + equipment + (cost - materials - equipment) * pM.markup) * 100
  ) / 100;
  // НДС считаем в ЦЕЛЫХ копейках, а не через float-произведение (D-181).
  // `Math.round(priceNoVat * p.vat * 100) / 100` давал ошибку в 1 копейку на полугранице:
  // 9 785 921,25 × 0,22 = 2 152 902,6750, но float-произведение уходит на 1 ULP ниже половины
  // (215290267.49999997) → Math.round давал .67 вместо .68. Переводим цену в копейки (целое),
  // ставку — в базисные пункты (22 % → 2200), поэтому произведение остаётся целым и точным.
  const priceKop = Math.round(priceNoVat * 100);
  const vatBasisPoints = Math.round(p.vat * 10000);
  const vatAmount = Math.round(priceKop * vatBasisPoints / 10000) / 100;
  const priceWithVat = Math.round((priceKop + Math.round(priceKop * vatBasisPoints / 10000))) / 100;

  // Чистая прибыль после налога на прибыль (D-184).
  // Маржа = цена без НДС − себестоимость; налог на прибыль берём с маржи (если она положительна),
  // чистая = маржа − налог. Ставка `income_tax` — доля (0.25), из settings.income_tax_rate.
  const marginRub = Math.round((priceNoVat - cost) * 100) / 100;
  const incomeTaxAmount = marginRub > 0 ? Math.round(marginRub * p.income_tax * 100) / 100 : 0;
  const netProfit = Math.round((marginRub - incomeTaxAmount) * 100) / 100;

  // Чел-смены: сколько человеко-смен оплачено на проекте (рабочие + мастера, по сменам и суткам).
  // Без этой величины «прибыль на чел/смену» показать нечем — она и есть знаменатель.
  //
  // Источник — строки A после applyTechPlanRows: это те человеко-смены, за
  // которые мы реально платим (ФОТ считается как Σ qty × ставка по этим же
  // строкам). Раньше считали только рабочих и мастеров, и знаменатель
  // расходился со строками A: на 2144 psh=48 против 84 в таблице, на 2158
  // 104 против 222 (верификатор 10.11.2026). Инвариант: psh == Σ qty строк A.
  //
  // Фолбэк на параметры обязателен: сметы, собранные по параметрам (без
  // структурной бригады, см. composeFromRecomputed), иначе получали 0 и теряли
  // KPI «прибыль на чел·смену» в модалке, письме директору и тексте сметы.
  // Человеко-смены бригады на объекте — ТОЛЬКО строки, собранные из crew[].
  // Раньше брали всю секцию A, и в знаменатель KPI «прибыль на чел·смену»
  // попадали «Подготовка на складе» (A5) и «Дни дороги» (A6) — это не смены
  // на объекте и у них другая ставка. Дорожные и складские смены считаем
  // отдельно, чтобы расхождение было видно, а не «сходилось» любой ценой.
  const personShiftsFromRows = (est.rows || []).reduce((s, r) => {
    if (!r || r.kind !== 'line' || String(r.section) !== 'A') return s;
    if (r.tech_from !== 'crew') return s;
    return s + num(r.qty);
  }, 0);
  const personShiftsAllA = (est.rows || []).reduce((s, r) => {
    if (!r || r.kind !== 'line' || String(r.section) !== 'A') return s;
    return s + num(r.qty);
  }, 0);
  const personShifts = personShiftsFromRows > 0
    ? personShiftsFromRows
    : (num(p.work_days) * num(p.shifts_per_day)
      * (num(p.workers_per_shift) + num(p.masters_per_shift)));
  // «Прочие» смены: подготовка на складе + дни дороги. Справочно.
  const personShiftsOther = Math.max(0, Math.round((personShiftsAllA - personShiftsFromRows) * 1000) / 1000);
  const profitPerPersonShift = personShifts > 0
    ? Math.round(netProfit / personShifts * 100) / 100
    : null;

  // Человеко-часы: из техплана, если бригада задана структурно; иначе из параметров.
  const peoplePerShift = crewPerShift(est.crew, p);
  const shiftHours = num(p.shift_hours) > 0 ? num(p.shift_hours) : 12;
  // ── Производительные часы смены (дефект 14.11.2026, тендер 2138) ─────────
  // План считает срок от `h_net` = shift_hours − потери (обед, ПЗР, перекуры,
  // пересменка): при 12 ч это 9.25 ч. Смета же брала полные 12 ч, и
  // человеко-часы расходились с планом на коэффициент 9.25/12 = 0.77.
  //
  // На #2138 это давало 169 372 чел·ч в плане против 112 728 в смете —
  // 33 % расхождения, из-за которого ФОТ и цена в ТКП считались по двум
  // разным нормативам. Теперь смета берёт те же h_net, что и план.
  //
  // Что остаётся полным: `shift_hours` в строке сметы (это режим объекта,
  // его видит заказчик). Что меняется: база для трудозатрат — производительные
  // часы, потому что работник не работает без обеда.
  // ── Сверка с планом: смены и производительные часы ───────────────────────
  //
  // План при сроке от MH (`mh_invariant`) уже разложил смены внутри:
  //   work_days = MH / (люди × h_net × смен_в_сутки)
  // Поэтому домножать на смены повторно нельзя — qty удвоится (это уже
  // ловили 21.10: 21 480 смен против 10 710 по MH). Но и терять смены нельзя:
  // без них человеко-часы падают ровно вдвое (дефект 14.11.2026, #2138:
  // 86 895 вместо 169 372).
  //
  // Решение: база — `h_net × смен_в_сутки` в ОДНИХ СУТКАХ. Это ровно те
  // производительные часы, из которых план вывел срок. Режим объекта для
  // подписи берём отдельно из `shift_hours` (его видит заказчик).
  const hNetBase = (() => {
    const direct = num(p.h_net);
    const withShifts = num(p.h_net_per_day);
    if (withShifts > 0) return withShifts;
    const shifts = num(p.shifts_per_day) > 0 ? num(p.shifts_per_day) : 1;
    if (direct > 0) return direct * shifts;
    // Потери смены: обед, ПЗР, перекуры, пересменка. Те же нормативы, что
    // в schedule-model.shiftCapacity — держим ЛОКАЛЬНО, потому что модуль
    // зеркалируется в браузер и require() там нельзя.
    const losses = num(p.loss_min) > 0 ? num(p.loss_min) : 165;
    const net = (shiftHours - losses / 60) * shifts;
    return net > 0 ? Math.round(net * 100) / 100 : shiftHours * shifts;
  })();
  // Совместимость: старое имя использовалось ниже в расчёте ролей.
  const hNet = hNetBase;
  // ── Человеко-часы: сумма по РОЛЯМ ────────────────────────────────────────
  // Каждая роль платится за СВОИ смены в сутки. Часы одной смены —
  // производительные (`h_net`, без обеда и ПЗР): работник не работает
  // бесплатно, но и не работает всю смену.
  //
  // `shifts_per_day` в параметрах — режим ОБЪЕКТА (сколько смен идёт работа).
  // `shifts_locked` у роли — её собственный график (у ИТР и ОТ одна смена,
  // даже если объект работает в две). Раньше объектные смены применялись ко
  // всем ролям сразу, и ИТР «удваивался» (верификатор 10.11.2026).
  const hoursPerShift = (() => {
    // Одна смена производительных часов: hNetBase при одной смене.
    const shifts = num(p.shifts_per_day) > 0 ? num(p.shifts_per_day) : 1;
    if (num(p.h_net) > 0) return num(p.h_net);
    return Math.round((hNetBase / shifts) * 100) / 100;
  })();
  const manHoursFromCrew = (est.crew || []).reduce((s, c) => {
    const roleShifts = (c.shifts_locked && num(c.shifts_per_day) > 0)
      ? num(c.shifts_per_day)
      : (num(p.shifts_per_day) || 1);
    const roleHours = num(c.hours_per_shift) > 0 ? num(c.hours_per_shift) : hoursPerShift;
    return s + num(c.count) * num(p.work_days) * roleShifts * roleHours;
  }, 0);
  // ── Часы из РАБОТ главнее часов из состава (дефект 16.11.2026, 2127) ────
  // `Σ count × work_days × смены × часы` верно только если ВСЯ бригада стоит
  // на объекте все сутки. На 2127: 11 человек × 208 дней × 2 × 9.25 =
  // 40 404 чел·ч при заказчике 17 476 — перерасход в 2.3 раза. Отсюда ФОТ
  // 27.6 млн, себестоимость 57 млн и цена 82.6 млн без НДС.
  //
  // Причина: `work_days` — СУММА суток по позициям, которые идут
  // ПОСЛЕДОВАТЕЛЬНО, а не параллельно всей бригадой. На каждой позиции своё
  // звено и свои сутки; складывать людей со всех позиций нельзя.
  //
  // Правило: если у работ есть собственные часы (labor_hours от заказчика или
  // из нормы) — берём ИХ. Это первичный факт, он не зависит от того, как
  // сгруппировали бригады. Состав остаётся резервом, когда часов нет вовсе.
  const mhFromWorks = (est.works || []).reduce((s, w) => {
    const lh = num(w && w.labor_hours);
    return s + (lh > 0 ? lh : 0);
  }, 0);
  // ── Часы работ важнее часов состава (дефект 16.11.2026, тендер 2127) ─────
  // `Σ count × work_days × смены × часы` верно, когда ВСЯ бригада стоит на
  // объекте все сутки. На 2127 это дало 11 чел × 111 дней × 2 × 9.25 =
  // 22 583 чел·ч при заказчике 8 717 — перерасход в 2.6 раза, то есть
  // завышенные ФОТ, накладные и цена в ТКП.
  //
  // Причина: `work_days` = СУММА суток по 20 позициям, которые идут
  // ПОСЛЕДОВАТЕЛЬНО. Не все 11 человек работают все 111 дней — на каждой
  // позиции своё звено.
  //
  // Правило: если работы дали собственные часы (labor_hours) или известна
  // сумма MH, берём ИХ — это первичный факт. Состав нужен только как
  // резерв, когда часов нет вовсе.
  const mhDeclared = num(p.man_hours);   // из плана просчёта, если передан
  const crewHours = mhFromWorks > 0 ? mhFromWorks : (mhDeclared > 0 ? mhDeclared : manHoursFromCrew);
  const manHours = Math.round(
    (crewHours > 0
      ? crewHours
      // Fallback без crew[]: люди × сутки × смены × ПРОИЗВОДИТЕЛЬНЫЕ часы.
      // Раньше здесь стояли полные `shiftHours`, и человеко-часы расходились
      // с планом на 33 % (дефект 14.11.2026, тендер 2138).
      : num(p.work_days) * num(p.shifts_per_day) * peoplePerShift * hoursPerShift) * 100
  ) / 100;
  const crewHeadcount = (est.crew || []).reduce((s, c) => s + num(c.count), 0) || peoplePerShift;

  const totalsMap = {
    // Откуда взят срок и было ли расхождение с параметрами — чтобы РП видел
    // подмену цифры, а не принимал её на веру.
    work_days: num(p.work_days, 0) || null,
    work_days_source: est.work_days_source || 'params',
    work_days_conflict: est.work_days_conflict || null,
    fot, fot_tax: fotTax, fot_tax_base: fotTaxBase, personnel, current, travel, transport, materials,
    equipment_purchase: equipmentPurchase,
    equipment_rental: equipmentRental,
    equipment,
    equipment_planned: equipmentPlanned,
    equipment_purchase_full: equipmentPurchaseFull,
    equipment_rental_full: equipmentRentalFull,
    direct, overhead, contingency, cost,
    price_no_vat: priceNoVat, vat_amount: vatAmount, price_with_vat: priceWithVat,
    margin_rub: marginRub,
    income_tax_amount: incomeTaxAmount,
    net_profit: netProfit,
    person_shifts: personShifts,
    person_shifts_all_a: personShiftsAllA,
    person_shifts_other: personShiftsOther,
    man_hours: manHours,
    crew_headcount: crewHeadcount,
    crew_roles: (est.crew || []).length,
    mtr_count: (est.mtr || []).length,
    profit_per_person_shift: profitPerPersonShift
  };

  for (const r of est.rows) {
    if (r.kind === 'subtotal' && r.sumOf) {
      const sec = r.section;
      r.sum = sumSectionLines(sec);
      r.qty = null;
      r.price = null;
    }
    if (r.kind === 'rollup' && r.sumExpr && totalsMap[r.sumExpr] != null) {
      r.sum = totalsMap[r.sumExpr];
      r.qty = null;
      r.price = null;
    }
  }

  est.totals = {
    ...totalsMap,
    vat_pct: Math.round(p.vat * 1000) / 10,
    income_tax_pct: Math.round(p.income_tax * 1000) / 10,
    markup: pM.markup,
    margin_pct: Math.round((pM.markup - 1) * 1000) / 10
  };

  // Совместимость с UI Quick
  est.items = toFlatItems(est);
  est.subtotal = Math.round(cost);
  est.total_without_vat = Math.round(priceNoVat);
  est.total_with_vat = Math.round(priceWithVat);
  est.vat_pct = est.totals.vat_pct;
  est.vat_sum = Math.round(vatAmount);

  return est;
}

function toFlatItems(est) {
  const items = [];
  for (const r of (est.rows || [])) {
    if (r.kind !== 'line') continue;
    if (!(num(r.sum) > 0) && !(num(r.price) > 0)) continue;
    const share = normalizeSharePct(r.sharePct);
    const item = {
      name: r.name,
      unit: r.unit || '',
      qty: num(r.qty),
      price: num(r.price),
      total: num(r.sum),
      section: r.section,
      code: r.code,
      id: r.id
    };
    if (share < 1) {
      item.share_pct = share;
      item.full_total = Math.round(num(r.qty) * num(r.price) * 100) / 100;
    }
    items.push(item);
  }
  // Виртуальные rollup-строки для старого _calcTotals (сумма items = cost)
  const t = est.totals || {};
  if (t.fot_tax > 0) {
    items.push({ name: `ФОТ-налог (${Math.round((est.params?.fot_tax || 0.55) * 100)}%)`, unit: 'усл.', qty: 1, price: Math.round(t.fot_tax), total: Math.round(t.fot_tax), virtual: true });
  }
  // personnel already includes fot+tax via A lines + virtual tax — but A lines only have fot.
  // Old UI summed all items as cost. So we need: A lines + tax + B + C + D + E + overhead + contingency
  if (t.overhead > 0) {
    items.push({ name: `Накладные (${Math.round((est.params?.overhead || 0) * 100)}%)`, unit: 'усл.', qty: 1, price: Math.round(t.overhead), total: Math.round(t.overhead), virtual: true });
  }
  if (t.contingency > 0) {
    items.push({ name: `Непредвиденные (${Math.round((est.params?.contingency || 0) * 100)}%)`, unit: 'усл.', qty: 1, price: Math.round(t.contingency), total: Math.round(t.contingency), virtual: true });
  }
  return items;
}

function toText(est) {
  if (!est) return '(смета пустая)';
  const e = est.template === 'asgard_v1' ? est : recalcAsgardSmeta(est);
  const p = e.params || {};
  const lines = [];
  lines.push('═══ ПАРАМЕТРЫ (редактируемые) ═══');
  for (const meta of PARAM_LABELS) {
    lines.push(`- ${meta.label}: ${p[meta.key]} ${meta.unit || ''}`);
  }
  lines.push('');
  lines.push('═══ КАЛЬКУЛЯЦИЯ ═══');
  for (const r of e.rows || []) {
    if (r.kind === 'section') {
      lines.push(`\n${r.name}`);
      continue;
    }
    if (r.kind === 'info') {
      const ref = num(r.sum) > 0 ? ` ≈ ${Math.round(r.sum).toLocaleString('ru-RU')} ₽ (справочно, в расходы не входит)` : ' (справочно)';
      lines.push(`  ${r.code || ''} ${r.name}: ${r.qty != null ? r.qty : ''} ${r.unit || ''}${ref}`);
      continue;
    }
    if (r.kind === 'line') {
      const share = normalizeSharePct(r.sharePct);
      const shareTxt = share < 1 ? ` (в себестоимость ${Math.round(share * 1000) / 10}%)` : '';
      lines.push(`  ${r.code || ''} ${r.name}: ${r.qty} ${r.unit || ''} × ${r.price} = ${Math.round(r.sum).toLocaleString('ru-RU')} ₽${shareTxt}${r.override ? ' [правка РП]' : ''}`);
    } else if (r.kind === 'subtotal' || r.kind === 'rollup') {
      lines.push(`  → ${r.name}: ${Math.round(num(r.sum)).toLocaleString('ru-RU')} ₽`);
    }
  }
  const t = e.totals || {};
  lines.push('');
  lines.push(`Итого с/с: ${Math.round(t.cost || 0).toLocaleString('ru-RU')} ₽`);
  lines.push(`КП без НДС (×${p.markup}): ${Math.round(t.price_no_vat || 0).toLocaleString('ru-RU')} ₽`);
  lines.push(`КП с НДС ${Math.round((p.vat || 0) * 100)}%: ${Math.round(t.price_with_vat || 0).toLocaleString('ru-RU')} ₽`);
  lines.push(`Маржа: ${Math.round(t.margin_rub || 0).toLocaleString('ru-RU')} ₽`);
  lines.push(`Налог на прибыль ${Math.round((p.income_tax || 0) * 100)}%: ${Math.round(t.income_tax_amount || 0).toLocaleString('ru-RU')} ₽`);
  lines.push(`ЧИСТАЯ ПРИБЫЛЬ: ${Math.round(t.net_profit || 0).toLocaleString('ru-RU')} ₽`);
  if (t.person_shifts > 0 && t.profit_per_person_shift != null) {
    lines.push(`Прибыль на чел·смену: ${Math.round(t.profit_per_person_shift).toLocaleString('ru-RU')} ₽ (чел·смен: ${t.person_shifts})`);
  }
  return lines.join('\n');
}

function pushAiLines(rows, section, list, defaultUnit) {
  const insertBefore = rows.findIndex((r) => r.section === section && (r.kind === 'subtotal' || (r.kind === 'rollup' && r.code && r.code.endsWith('_TOT'))));
  const idx = insertBefore >= 0 ? insertBefore : rows.length;
  let n = 0;
  for (const raw of list || []) {
    const name = raw.description || raw.name || raw.item || raw.role || '';
    const nameL = String(name).trim().toLowerCase();
    if (!nameL || nameL === '<нет>' || nameL === 'нет' || nameL === '-') continue;
    const qty = num(raw.count ?? raw.qty ?? raw.volume_liters, 1);
    const total = num(raw.total ?? raw.amount);
    const price = num(raw.price ?? raw.unit_price ?? raw.rate_per_day ?? (qty > 0 ? total / qty : 0));
    if (!(total > 0) && !(price > 0)) continue;
    n += 1;
    rows.splice(idx + n - 1, 0, {
      id: `${section.toLowerCase()}_ai_${n}_${Date.now()}`,
      kind: 'line',
      section,
      code: `${section}X${n}`,
      name: String(name).slice(0, 200),
      unit: raw.unit || defaultUnit || 'шт',
      qty,
      price: Math.round(price),
      override: true,
      editable: { qty: true, price: true, name: true }
    });
  }
}

/**
 * Собрать asgard_v1 из validateAndRecomputeMath + ai.estimate.
 */
function composeFromRecomputed(ai, recomputed) {
  const settings = (recomputed && recomputed.settings) || {};
  const calc = (recomputed && recomputed.calculation) || {};
  const totals = (recomputed && recomputed.totals) || {};
  const estAi = (ai && ai.estimate) || {};

  const workDays = num(estAi.work_days ?? settings.work_days, DEFAULT_PARAMS.work_days);
  const roadDays = num(estAi.road_days ?? settings.road_days, DEFAULT_PARAMS.road_days);

  // Вытащим бригаду из personnel
  let workers = DEFAULT_PARAMS.workers_per_shift;
  let masters = DEFAULT_PARAMS.masters_per_shift;
  let rateW = DEFAULT_PARAMS.rate_worker;
  let rateM = DEFAULT_PARAMS.rate_master;
  for (const r of calc.personnel || []) {
    const role = String(r.role || r.item || '').toLowerCase();
    const count = num(r.count, 0);
    const rate = num(r.rate_per_day, 0);
    if (/мастер/.test(role) && count > 0) {
      masters = count;
      if (rate > 0) rateM = rate;
    } else if (/рабоч|слесар|исполн/.test(role) && count > 0) {
      workers = count;
      if (rate > 0) rateW = rate;
    }
  }

  const markup = num(totals.markup_multiplier ?? settings.markup_multiplier ?? estAi.markup_multiplier, DEFAULT_PARAMS.markup);

  const params = mergeParams({
    work_days: workDays,
    road_days: roadDays,
    mob_days: num(settings.mob_days, 4),
    trip_count: num(estAi.trip_count ?? settings.trip_count, 1),
    shifts_per_day: num(settings.shifts_per_day, 2),
    workers_per_shift: workers,
    masters_per_shift: masters,
    rate_worker: rateW,
    rate_master: rateM,
    rate_itr: num(settings.itr_rate_per_day, 10000),
    rate_road: num(settings.road_day_rate ?? settings.per_diem_road, 3000),
    meals: num(settings.meals_per_day ?? settings.per_diem_per_day, 1000),
    lodging: num(settings.lodging_per_night, 1250),
    siz: num(settings.siz_per_person, 15000),
    fot_tax: ratio(settings.fot_tax_pct ?? 55, 0.55),
    overhead: ratio(settings.overhead_pct ?? 10, 0.1),
    contingency: ratio(totals.contingency_pct ?? settings.contingency_pct ?? 5, 0.05),
    markup: markup >= 1 ? markup : 1 + markup,
    // НДС: приоритет — ставка сметы → настройка → 22 % (ставка 2026).
    vat: ratio(totals.vat_pct ?? settings.vat_default_pct ?? settings.vat_pct ?? 22, 0.22),
    income_tax: ratio(settings.income_tax_rate ?? totals.income_tax_pct ?? 25, 0.25)
  });

  let rows = skeletonRows();

  // Заполнить B4/B5/D1 из AI current/transport суммами
  const currentSum = (calc.current_costs || []).reduce((s, r) => s + num(r.total), 0);
  const equip = (calc.current_costs || []).filter((r) => /амортиз|оборуд|авд|установ/i.test(String(r.description || r.name || '')));
  const consum = (calc.current_costs || []).filter((r) => !equip.includes(r));
  const b4 = rows.find((r) => r.id === 'b4');
  const b5 = rows.find((r) => r.id === 'b5');
  if (b4) {
    if (equip.length) {
      b4.price = Math.round(equip.reduce((s, r) => s + num(r.total), 0));
      b4.name = equip.map((r) => r.description || r.name).filter(Boolean).join('; ').slice(0, 180) || b4.name;
      b4.override = true;
    } else if (currentSum > 0) {
      b4.price = Math.round(currentSum * 0.7);
      b4.override = true;
    }
  }
  if (b5) {
    if (consum.length) {
      b5.price = Math.round(consum.reduce((s, r) => s + num(r.total), 0));
      b5.override = true;
    } else if (currentSum > 0 && b4) {
      b5.price = Math.max(0, Math.round(currentSum - num(b4.price)));
      b5.override = true;
    }
  }

  // Travel tickets — добавить как линии C (после c2)
  const travelExtra = (calc.travel || []).filter((r) => {
    const n = String(r.description || r.name || '').toLowerCase();
    return /билет|поезд|авиа|такси|транспорт/.test(n) || (!/пайков|прожив/.test(n) && num(r.total) > 0);
  });
  // Не дублируем пайковые/проживание — они из params
  pushAiLines(
    rows,
    'C',
    travelExtra.filter((r) => !/пайков|прожив/i.test(String(r.description || r.name || ''))),
    'чел'
  );

  pushAiLines(rows, 'D', calc.transport || [], 'рейс');
  pushAiLines(rows, 'E', calc.chemistry || [], 'л');

  // Если AI дал точные чел·смены по ролям — override A1–A3
  for (const r of calc.personnel || []) {
    const role = String(r.role || '').toLowerCase();
    const days = num(r.days, workDays);
    const count = num(r.count, 1);
    const rate = num(r.rate_per_day);
    const total = num(r.total);
    const qty = count * days || (rate > 0 ? total / rate : 0);
    let target = null;
    if (/итр|рп|руковод/.test(role)) target = rows.find((x) => x.id === 'a1');
    else if (/мастер/.test(role)) target = rows.find((x) => x.id === 'a2');
    else if (/рабоч|слесар|исполн/.test(role)) target = rows.find((x) => x.id === 'a3');
    else if (/дорог/.test(role)) target = rows.find((x) => x.id === 'a6');
    else if (/склад|подготов/.test(role)) target = rows.find((x) => x.id === 'a5');
    if (target && qty > 0) {
      target.qty = Math.round(qty * 100) / 100;
      if (rate > 0) target.price = Math.round(rate);
      target.override = true;
      if (r.role) target.name = r.role;
    }
  }

  const meta = {
    title: estAi.title || 'Смета — расчёт себестоимости',
    customer: (ai && ai.customer_name) || '',
    object: estAi.object || '',
    executor: 'ООО «АСГАРД-Сервис»',
    terms: estAi.payment_terms || '',
    work_schedule: estAi.deadline || `${workDays} раб.сут; дорога ${roadDays} дн`
  };

  return recalcAsgardSmeta({ template: 'asgard_v1', meta, params, rows });
}

/**
 * Тестовый эталон Сегежи (цифры из xlsx).
 */
function segezhaFixtureParams() {
  return mergeParams({
    shifts_per_day: 2,
    workers_per_shift: 9,
    masters_per_shift: 1,
    work_days: 18,
    road_days: 2,
    mob_days: 4,
    trip_count: 3,
    rate_worker: 6500,
    rate_master: 8000,
    rate_itr: 10000,
    rate_road: 3000,
    meals: 1000,
    lodging: 1500,
    siz: 15000,
    fot_tax: 0.55,
    overhead: 0.15,
    contingency: 0.1,
    markup: 1.5,
    material_markup: 1.25,
    // НДС — действующая ставка; настройка CRM перекрывает (см. DEFAULT_PARAMS).
    vat: 0.22,
    income_tax: 0.25
  });
}

root.AsgardSmeta = {
  DEFAULT_PARAMS,
  PARAM_LABELS,
  CREW_ROLES,
  MTR_SOURCES,
  mergeParams,
  normalizeSharePct,
  normalizeIsoDate,
  addDaysIso,
  normalizeCrew,
  normalizeMtr,
  normalizeWorks,
  deriveWorkDaysFromWorks,
  normalizeSchedule,
  classifyMobileRole,
  equipmentDepreciation,
  describeTechPlan,
  skeletonRows,
  mergeSkeletonRows,
  recalcAsgardSmeta,
  composeFromRecomputed,
  toFlatItems,
  toText,
  segezhaFixtureParams,
  evalQtyExpr,
  evalPriceExpr
};
})(typeof window !== 'undefined' ? window : globalThis);

'use strict';

/**
 * D-559 (01.12.2026): «что за расход» для очереди оплаты и реестра.
 *
 * ПОЧЕМУ ОТДЕЛЬНЫЙ МОДУЛЬ. В D-548 я завёл `spendLabel` внутри роута
 * `payment-invoices.js`, и категория появилась только там. Очередь
 * БУХГАЛТЕРИИ идёт через другой эндпоинт (`approval.js`) — и в ней категории
 * не было вовсе. Заказчик: «я же просил сделать, чтобы было видно, куда идёт
 * расход — работа, офис, склад или другое. Ты отчитался, что сделал».
 * Теперь функция живёт здесь, и её зовут ОБА эндпоинта: копий нет, словарь
 * отделов один.
 */

const DEPT_LABELS = {
  office: 'Офис / АХО',
  chancery: 'Делопроизводство',
  tender: 'Тендерный',
  pdo: 'ПДО',
  pto: 'ПТО',
  directorate: 'Дирекция',
  it: 'IT / связь / ЭДО',
  hr: 'HR',
  buh: 'Бухгалтерия',
  other: 'другой отдел',
};

const KIND_LABEL = {
  work: 'Работы',
  office: 'Офис',
  warehouse: 'Склад',
  other: 'Прочее',
};

const KIND_ICON = {
  work: '🏗',
  office: '🏢',
  warehouse: '📦',
  other: '🧾',
  unknown: '❔',
};

/**
 * Подпись «что за расход».
 *
 * @param {{spend_kind?:string, dept_code?:string, work_title?:string}} row
 * @returns {{code:string, label:string, detail:string|null, full:string|null, missing?:string|null, icon:string}}
 */
function spendLabel(row) {
  const r = row || {};
  /* D-574 (14.12.2026, заказчик): «почему у части счетов вид расхода не указан,
     хотя инициатор указал работу». Причина: инициатор в мастере выбирал объект,
     и он писался в `payment_invoices.work_id`. Но очередь директора брала
     `work_title` ТОЛЬКО из карточки реестра (`LEFT JOIN works w ON w.id = d.work_id`),
     а карточки на момент согласования ещё нет (`doc_registry_id IS NULL`).
     Значит work_title приходил NULL, `kind` оставался пустым — и подпись падала
     в «❔ Вид расхода не указан». На проде так выглядели 4 счёта из 16
     (#588/592/595 Пираев, #607 Морозов), а по всей таблице — 86 счетов.

     Правило: если инициатор выбрал объект работ, вид расхода — «Работы», даже
     когда `spend_kind` не заполнен (старые записи, импорт из ЭДО, счета до
     появления поля). Отсутствие тега не должно прятать уже известный факт. */
  const rawKind = String(r.spend_kind || '').trim();
  const hasWork = Number(r.work_id || 0) > 0 || !!String(r.work_title || '').trim();
  const kind = rawKind || (hasWork ? 'work' : '');

  if (kind === 'work') {
    const w = String(r.work_title || '').trim();
    const short = w ? (w.length > 48 ? w.slice(0, 47) + '…' : w) : null;
    return {
      code: 'work',
      label: KIND_LABEL.work,
      detail: short,
      full: w || null,
      // Работы без объекта не попадут в смету — говорим об этом сразу.
      missing: short ? null : 'объект не указан',
      icon: KIND_ICON.work,
    };
  }

  if (kind === 'office') {
    const d = String(r.dept_code || '').trim();
    return {
      code: 'office',
      label: KIND_LABEL.office,
      detail: d ? (DEPT_LABELS[d] || d) : null,
      full: d || null,
      // Отдел не блокирует карточку (старые счета его не имеют), но видеть полезно.
      missing: d ? null : 'отдел не указан',
      icon: KIND_ICON.office,
    };
  }

  if (kind === 'warehouse') {
    return { code: 'warehouse', label: KIND_LABEL.warehouse, detail: null, full: null, missing: null, icon: KIND_ICON.warehouse };
  }

  if (kind === 'other') {
    return { code: 'other', label: KIND_LABEL.other, detail: null, full: null, missing: null, icon: KIND_ICON.other };
  }

  // spend_kind не заполнен — не врём «Работы», честно говорим «не указан».
  return {
    code: 'unknown',
    label: 'Вид расхода не указан',
    detail: null,
    full: null,
    missing: null,
    icon: KIND_ICON.unknown,
  };
}

/** Цвет акцента подписи — одинаковый на десктопе и в мобилке. */
function spendTone(code) {
  return code === 'office' ? '#2563eb'
    : code === 'warehouse' ? '#7c3aed'
      : code === 'work' ? '#0f766e'
        : code === 'other' ? '#b45309' : '#6b7280';
}

module.exports = { spendLabel, spendTone, DEPT_LABELS, KIND_LABEL, KIND_ICON };

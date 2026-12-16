'use strict';
/**
 * mimir-crm-manifest.js — каталог адресов CRM, доступных Мимиру.
 *
 * ── Зачем (15.12.2026) ──────────────────────────────────────────────────
 * Мимир умеет 103 инструмента, но это не весь CRM: закрыть анализ, поставить
 * задачу, подать заявку на пропуск, посмотреть график оплат — всё это живёт
 * в роутах, инструмента нет. Заводить инструмент на каждый адрес бессмысленно:
 * их 2326.
 *
 * Манифест — список проверенных адресов с человеческой подписью. Мимир
 * вызывает их через `crm_call` от имени ТОГО ЖЕ пользователя: тот же JWT,
 * те же `requireRoles`/`requirePermission`, те же ответы. Права не
 * изобретаются — используется контур CRM.
 *
 * ── Почему не все 2326 сразу ────────────────────────────────────────────
 * Часть адресов не чистый REST (`/api/data/:table` — таблица в пути, операция
 * в теле), часть — служебные (вебхуки, SSE, upload). В манифест попадает то,
 * что проверено вызовом. Расширение — новая строка, без нового инструмента.
 *
 * ── Формат записи ───────────────────────────────────────────────────────
 *   id      — стабильный ключ для ссылок («pm-duty.rp-review.finalize»)
 *   module  — группа для crm_discover (rp-review, tasks, docs, ...)
 *   label   — что это человеческими словами (его читает модель и РП)
 *   method  — GET | POST | PUT | PATCH | DELETE
 *   path    — шаблон с `:id`; значения подставляет crm_call
 *   write   — true, если меняет данные (→ подтверждение РП)
 *   params  — какие параметры принимает (имя → описание)
 *   expect  — что вернёт (для теста контракта)
 */

/**
 * @typedef {{id:string, module:string, label:string, method:string,
 *            path:string, write:boolean, params?:object, expect?:string}} ManifestEntry
 */

/** @type {ManifestEntry[]} */
const MANIFEST = [
  // ═══ Карточка анализа РП (pm-duty) ═══════════════════════════════════════
  // Закрытие анализа — главный сценарий: отдельного инструмента нет и не
  // нужно, это тот же PUT, что кнопка «Закрыть» в UI, с гейтом чек-листа.
  {
    id: 'pm-duty.rp-review.get',
    module: 'rp-review',
    label: 'Карточка анализа по тендеру: решение, объёмы, риски, готовность',
    method: 'GET',
    path: '/api/pm-duty/:id/rp-review',
    write: false,
    params: { id: 'ID тендера' },
    expect: 'объект карточки анализа'
  },
  {
    id: 'pm-duty.rp-review.finalize',
    module: 'rp-review',
    label: 'Закрыть анализ: submit (подаём) или reject (не подаём) с причиной',
    method: 'PUT',
    path: '/api/pm-duty/:id/rp-review',
    write: true,
    params: {
      id: 'ID тендера',
      decision: 'submit | reject',
      is_final: 'true — закрыть',
      mode: 'analysis',
      reject_reason: 'причина отказа (для reject)'
    },
    expect: 'is_final=true и snapshot с решением'
  },
  {
    id: 'pm-duty.rp-review.reopen',
    module: 'rp-review',
    label: 'Переоткрыть закрытый анализ для правок',
    method: 'POST',
    path: '/api/pm-duty/:id/rp-review/reopen-analysis',
    write: true,
    params: { id: 'ID тендера' },
    expect: 'анализ снова в работе'
  },
  {
    id: 'pm-duty.rp-review.messages',
    module: 'rp-review',
    label: 'Переписка по карточке анализа (сообщения РП и ТО)',
    method: 'GET',
    path: '/api/pm-duty/:id/rp-review/messages',
    write: false,
    params: { id: 'ID тендера' },
    expect: 'массив сообщений'
  },

  // ═══ Задачи ══════════════════════════════════════════════════════════════
  {
    id: 'tasks.list',
    module: 'tasks',
    label: 'Мои задачи: срок, приоритет, объект',
    method: 'GET',
    path: '/api/tasks',
    write: false,
    expect: 'массив задач'
  },
  {
    id: 'tasks.create',
    module: 'tasks',
    label: 'Поставить задачу (себе или коллеге)',
    method: 'POST',
    path: '/api/tasks',
    write: true,
    params: { title: 'что сделать', assignee_id: 'кому', due_date: 'срок', description: 'детали' },
    expect: 'созданная задача с id'
  },

  // ═══ Документы ═══════════════════════════════════════════════════════════
  // Реестр документов — единая входная точка по файлам (заменил выдуманный
  // `/api/tenders/:id/documents`: такого роута в системе нет, проверено
  // сверкой манифеста с 2315 объявлениями).
  {
    id: 'doc-registry.list',
    module: 'docs',
    label: 'Реестр документов: имя, тип, размер, к какому объекту привязан',
    method: 'GET',
    path: '/api/doc-registry',
    write: false,
    expect: 'массив документов'
  },
  {
    id: 'doc-registry.facets',
    module: 'docs',
    label: 'Счётчики реестра документов: сколько по типам и владельцам',
    method: 'GET',
    path: '/api/doc-registry/facets',
    write: false,
    expect: 'объект счётчиков'
  },

  // ═══ Просчёты ════════════════════════════════════════════════════════════
  {
    id: 'estimates.by-tender',
    module: 'estimates',
    label: 'Просчёты по тендеру и суммы',
    method: 'GET',
    path: '/api/estimates',
    write: false,
    params: { tender_id: 'ID тендера' },
    expect: 'массив просчётов'
  },

  // ═══ Счета и акты ════════════════════════════════════════════════════════
  {
    id: 'invoices.list',
    module: 'invoices',
    label: 'Счета: дата, контрагент, сумма, статус согласования',
    method: 'GET',
    path: '/api/invoices',
    write: false,
    expect: 'массив счетов'
  },
  {
    id: 'acts.list',
    module: 'acts',
    label: 'Акты выполненных работ',
    method: 'GET',
    path: '/api/acts',
    write: false,
    expect: 'массив актов'
  },

  // ═══ Касса ═══════════════════════════════════════════════════════════════
  {
    id: 'cash.requests',
    module: 'cash',
    label: 'Заявки на кассу: сумма, назначение, статус',
    method: 'GET',
    path: '/api/cash/requests',
    write: false,
    expect: 'массив заявок'
  },

  // ═══ Закупки ═════════════════════════════════════════════════════════════
  {
    id: 'procurement.requests',
    module: 'procurement',
    label: 'Заявки в закупку: что нужно, статус, поставщик',
    method: 'GET',
    path: '/api/procurement/requests',
    write: false,
    expect: 'массив заявок'
  },

  // ═══ Пропуска ════════════════════════════════════════════════════════════
  {
    id: 'permits.list',
    module: 'permits',
    label: 'Пропуска: кто, куда, срок действия',
    method: 'GET',
    path: '/api/permits',
    write: false,
    expect: 'массив пропусков'
  },

  // ═══ График оплат ════════════════════════════════════════════════════════
  {
    id: 'payments.schedule',
    module: 'payments',
    label: 'График оплат: что и когда платить',
    method: 'GET',
    path: '/api/payments/schedule',
    write: false,
    expect: 'массив платежей'
  }
];

/** Группы модулей для `crm_discover`. */
const MODULES = Array.from(new Set(MANIFEST.map((m) => m.module)));

/** Найти запись по id. */
function getEntry(id) {
  return MANIFEST.find((m) => m.id === String(id)) || null;
}

/** Записи модуля (для crm_discover). */
function byModule(module) {
  const key = String(module || '');
  return MANIFEST.filter((m) => !key || m.module === key);
}

/**
 * Подставить значения в шаблон пути.
 *
 * Два вида:
 *   `:id` — сегмент пути (`/api/pm-duty/:id/rp-review`)
 *   `{query}` — уйдёт в query string
 *
 * @param {ManifestEntry} entry
 * @param {object} params
 * @returns {{path:string, query:object, missing:string[]}}
 */
function resolvePath(entry, params) {
  const p = params || {};
  const query = {};
  const missing = [];

  const path = String(entry.path || '').replace(/:([a-z_][a-z0-9_]*)/gi, (_m, name) => {
    const v = p[name];
    if (v == null || v === '') { missing.push(name); return ':' + name; }
    return encodeURIComponent(String(v));
  });

  // Всё, что не ушло в путь, но объявлено в params и передано — в query,
  // кроме тела запроса (его crm_call кладёт отдельно).
  //
  // Проверяем по ШАБЛОНУ пути, а не по результату: после подстановки в
  // результате уже стоит `2195`, и проверка `path.includes(':id')` не
  // находила бы ничего — `id` дублировался в query и в пути (найдено
  // тестом harness: url выходил `/api/pm-duty/7/rp-review?id=7`).
  const template = String(entry.path || '');
  const bodyKeys = ['decision', 'reject_reason', 'title', 'description', 'assignee_id', 'due_date', 'is_final', 'mode', 'body'];
  Object.keys(p).forEach((k) => {
    if (template.includes(':' + k)) return;   // ушёл в путь
    if (bodyKeys.includes(k)) return;         // уйдёт в тело
    if (p[k] == null || p[k] === '') return;
    query[k] = p[k];
  });

  return { path, query, missing };
}

module.exports = {
  MANIFEST,
  MODULES,
  getEntry,
  byModule,
  resolvePath
};

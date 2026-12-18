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
 *            path:string, write:boolean, params?:object, expect?:string,
 *            roles?:string[]}} ManifestEntry
 */

/**
 * Роли, которым адрес реально доступен.
 *
 * ── Зачем (15.12.2026) ──────────────────────────────────────────────────
 * На soak-прогоне `/api/procurement/dashboard` под РП вернул 403: роут
 * закрыт `PROC_ROLES + DIR_ROLES`, и РП туда не ходит даже в интерфейсе.
 * Это правильно, но модель не знала — вызывала и получала отказ.
 *
 * `roles` — это НЕ фильтр доступа (его делает роут), а подсказка модели:
 * «под этой ролью адрес не откроется, не трать ход». Если `roles` не задан,
 * адрес считается доступным всем ролям чата.
 *
 * Значения сверены с `requireRoles` соответствующих роутов.
 */

/** @type {ManifestEntry[]} */
const CORE = [
  // ═══ Карточка анализа РП ═════════════════════════════════════════════════
  // Закрытие анализа — главный сценарий: отдельного инструмента нет и не
  // нужно, это тот же PUT, что кнопка «Закрыть» в UI, с гейтом чек-листа.
  //
  // ── Путь проверен на живом клоне (15.12.2026) ────────────────────────────
  // Раньше здесь стояло `/api/pm-duty/:id/rp-review` — такого адреса НЕТ:
  // роут объявлен в `reviewRoutes`, который регистрируется с префиксом
  // `/api/tenders` (index.js:1009). На прогоне вернулось 404 «Endpoint не
  // найден». Правильный адрес — `/api/tenders/:id/rp-review`.
  {
    id: 'pm-duty.rp-review.get',
    module: 'rp-review',
    label: 'Карточка анализа по тендеру: решение, объёмы, риски, готовность',
    method: 'GET',
    path: '/api/tenders/:id/rp-review',
    write: false,
    params: { id: 'ID тендера' },
    expect: 'объект карточки анализа'
  },
  {
    id: 'pm-duty.rp-review.finalize',
    module: 'rp-review',
    label: 'Закрыть анализ: submit (подаём) или reject (не подаём) с причиной. '
      + 'Тот же PUT, что кнопка «Закрыть анализ» в модалке РП; требует заполненного чек-листа',
    method: 'PUT',
    path: '/api/tenders/:id/rp-review',
    write: true,
    params: {
      id: 'ID тендера',
      decision: 'submit | reject',
      // ── Исправлено 16.12.2026 ──────────────────────────────────────────
      // Роут читает `b.finalize` (pm-duty.js:2512), поля `is_final` в теле
      // он не читает вовсе. Пока манифест описывал `is_final`, Мимир
      // слал его — роут делал save_draft вместо finalize_reject (беседы
      // 1275/1276). Контрактная сверка это ловит.
      finalize: 'true — закрыть анализ',
      mode: 'analysis',
      reject_reason: 'причина отказа текстом (для reject)',
      report_json: 'текущий разбор (мёржится с существующим, не затирать); '
        + 'категория отказа — report_json.reject_preset: spec | deadline | nmc | resources | other'
    },
    expect: 'is_final=true, analysis_finalized_at проставлен, snapshot с решением',
    // ── Проверка за собой (16.12.2026) ──────────────────────────────────
    // После PUT харнесс сам читает ту же карточку и сравнивает поле: если
    // 200, а analysis_finalized_at не появился (напр. роут сделал save_draft),
    // результату ставится ok:false — Мимир не сможет написать РП «закрыто».
    readback: { mode: 'same-path', changedField: 'review.analysis_finalized_at' }
  },
  {
    id: 'pm-duty.rp-review.reopen',
    module: 'rp-review',
    label: 'Переоткрыть закрытый анализ для правок',
    method: 'POST',
    path: '/api/tenders/:id/rp-review/reopen-analysis',
    write: true,
    params: { id: 'ID тендера' },
    expect: 'анализ снова в работе',
    // Переоткрытие снимает признак закрытия — проверяем, что он стал пуст.
    readback: { mode: 'same-path', changedField: 'review.analysis_finalized_at' }
  },
  {
    id: 'pm-duty.rp-review.messages',
    module: 'rp-review',
    label: 'Переписка по карточке анализа (сообщения РП и ТО)',
    method: 'GET',
    path: '/api/tenders/:id/rp-review/messages',
    write: false,
    params: { id: 'ID тендера' },
    expect: 'массив сообщений'
  },
  {
    id: 'pm-duty.rp-review.history',
    module: 'rp-review',
    label: 'История карточки анализа: кто и когда менял решение',
    method: 'GET',
    path: '/api/tenders/:id/rp-review/history',
    write: false,
    params: { id: 'ID тендера' },
    expect: 'массив событий'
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
    params: {
      title: 'что сделать',
      assignee_id: 'кому (ID пользователя)',
      deadline: 'срок (дата/ISO), поле роута — deadline, не due_date',
      description: 'детали',
      priority: 'urgent | high | normal | low'
    },
    expect: 'созданная задача с id',
    readback: { mode: 'idFrom', idFrom: 'task.id', path: '/api/tasks/:id' }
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
  // Путь проверен на живом клоне: `/api/cash/requests` дал 400, реальный
  // список заявок — `GET /api/cash` (роут `'/'` в cash.js).
  {
    id: 'cash.requests',
    module: 'cash',
    label: 'Заявки на кассу: сумма, назначение, статус',
    method: 'GET',
    path: '/api/cash',
    write: false,
    expect: 'массив заявок'
  },
  {
    id: 'cash.summary',
    module: 'cash',
    label: 'Сводка по кассе: сколько выдано, остаток',
    method: 'GET',
    path: '/api/cash/summary',
    write: false,
    expect: 'объект сводки'
  },

  // ═══ Закупки ═════════════════════════════════════════════════════════════
  // ── Исправлено 16.12.2026 генератором ─────────────────────────────────
  // Было `/api/procurement/requests` — такого адреса НЕТ. Реальный список
  // заявок — `GET /api/procurement` (роут `'/'` в procurement.js).
  // Защита слияния (`CORE` против каталога) поймала это на загрузке.
  {
    id: 'procurement.requests',
    module: 'procurement',
    label: 'Заявки в закупку: что нужно, статус, поставщик',
    method: 'GET',
    path: '/api/procurement',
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
  // Путь проверен на клоне: `/api/payments/schedule` дал 404, реальный
  // роут — `/api/payout-plan/schedule/:year/:month` (payout-plan.js:302).
  {
    id: 'payments.schedule',
    module: 'payments',
    label: 'График оплат на месяц: что и когда платить',
    method: 'GET',
    path: '/api/payout-plan/schedule/:year/:month',
    write: false,
    params: { year: 'год, например 2026', month: 'месяц 1–12' },
    expect: 'массив платежей по дням'
  },
  {
    id: 'payments.plan-month',
    module: 'payments',
    label: 'План выплат на месяц: обязательства и покрытие',
    method: 'GET',
    path: '/api/payout-plan/:year/:month',
    write: false,
    params: { year: 'год', month: 'месяц 1–12' },
    expect: 'план выплат'
  },

  // ═══ Воронка тендеров ════════════════════════════════════════════════════
  // Пути проверены по файлам роутов на клоне (15.12.2026).
  {
    id: 'tenders-hub.feed',
    module: 'tenders',
    label: 'Лента тендеров: что нового и что требует действия',
    method: 'GET',
    path: '/api/tenders-hub/feed',
    write: false,
    expect: 'лента объектов'
  },
  {
    id: 'tenders.list',
    module: 'tenders',
    label: 'Список тендеров с фильтрами (статус, РП, заказчик)',
    method: 'GET',
    path: '/api/tenders',
    write: false,
    expect: 'массив тендеров'
  },
  {
    id: 'tenders.stats',
    module: 'tenders',
    label: 'Сводка по тендерам: сколько по статусам и суммам',
    method: 'GET',
    path: '/api/tenders/stats/summary',
    write: false,
    expect: 'объект сводки'
  },
  {
    id: 'tenders.card',
    module: 'tenders',
    label: 'Карточка тендера целиком',
    method: 'GET',
    path: '/api/tenders/:id',
    write: false,
    params: { id: 'ID тендера' },
    expect: 'объект тендера'
  },
  {
    id: 'tenders.comments',
    module: 'tenders',
    label: 'Комментарии по тендеру',
    method: 'GET',
    path: '/api/tenders/:id/comments',
    write: false,
    params: { id: 'ID тендера' },
    expect: 'массив комментариев'
  },
  {
    id: 'tenders.history',
    module: 'tenders',
    label: 'История изменений тендера',
    method: 'GET',
    path: '/api/tenders/:id/history',
    write: false,
    params: { id: 'ID тендера' },
    expect: 'массив событий'
  },

  // ═══ Работы ══════════════════════════════════════════════════════════════
  {
    id: 'works.list',
    module: 'works',
    label: 'Список работ: объект, заказчик, сроки, статус',
    method: 'GET',
    path: '/api/works',
    write: false,
    expect: 'массив работ'
  },
  {
    id: 'works.card',
    module: 'works',
    label: 'Карточка работы целиком',
    method: 'GET',
    path: '/api/works/:id',
    write: false,
    params: { id: 'ID работы' },
    expect: 'объект работы'
  },
  {
    id: 'works.financial-summary',
    module: 'works',
    label: 'Финансовая сводка по работе: контракт, факт, расходы',
    method: 'GET',
    path: '/api/works/:id/financial-summary',
    write: false,
    params: { id: 'ID работы' },
    expect: 'сводка денег'
  },
  {
    id: 'works.analytics-team',
    module: 'works',
    label: 'Аналитика по работам команды: загрузка и деньги',
    method: 'GET',
    path: '/api/works/analytics/team',
    write: false,
    expect: 'аналитика'
  },

  // ═══ Задачи (расширение) ═════════════════════════════════════════════════
  {
    id: 'tasks.my',
    module: 'tasks',
    label: 'Мои задачи: только мне назначенные',
    method: 'GET',
    path: '/api/tasks/my',
    write: false,
    expect: 'массив задач'
  },
  {
    id: 'tasks.created',
    module: 'tasks',
    label: 'Задачи, которые я поставил другим',
    method: 'GET',
    path: '/api/tasks/created',
    write: false,
    expect: 'массив задач'
  },
  {
    id: 'tasks.stats',
    module: 'tasks',
    label: 'Статистика по задачам: сколько открыто, просрочено',
    method: 'GET',
    path: '/api/tasks/stats',
    write: false,
    expect: 'объект статистики'
  },

  // ═══ Закупки (расширение) ════════════════════════════════════════════════
  {
    id: 'procurement.dashboard',
    module: 'procurement',
    label: 'Сводка по закупкам: что в работе, что просрочено',
    method: 'GET',
    path: '/api/procurement/dashboard',
    write: false,
    // Роут закрыт PROC_ROLES + DIR_ROLES: РП туда не ходит и в интерфейсе.
    // Проверено на клоне: под РП вернулось 403.
    roles: ['PROC', 'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'],
    expect: 'объект сводки'
  },
  {
    id: 'procurement.card',
    module: 'procurement',
    label: 'Заявка в закупку целиком с позициями',
    method: 'GET',
    path: '/api/procurement/:id',
    write: false,
    params: { id: 'ID заявки' },
    expect: 'объект заявки'
  },
  {
    id: 'procurement.items',
    module: 'procurement',
    label: 'Позиции заявки в закупку',
    method: 'GET',
    path: '/api/procurement/:id/items',
    write: false,
    params: { id: 'ID заявки' },
    expect: 'массив позиций'
  },

  // ═══ Пропуска (расширение) ═══════════════════════════════════════════════
  {
    id: 'permits.stats',
    module: 'permits',
    label: 'Статистика пропусков: сколько действует, сколько истекает',
    method: 'GET',
    path: '/api/permits/stats',
    write: false,
    expect: 'объект статистики'
  },
  {
    id: 'permits.upcoming',
    module: 'permits',
    label: 'Пропуска, которые скоро истекают',
    method: 'GET',
    path: '/api/permits/upcoming',
    write: false,
    expect: 'массив пропусков'
  },
  {
    id: 'permits.matrix',
    module: 'permits',
    label: 'Матрица допусков: кто куда допущен',
    method: 'GET',
    path: '/api/permits/matrix',
    write: false,
    expect: 'матрица'
  },

  // ═══ Финансы: счета и акты (расширение) ═════════════════════════════════
  {
    id: 'invoices.stats',
    module: 'invoices',
    label: 'Сводка по счетам: суммы, просрочка, статусы',
    method: 'GET',
    path: '/api/invoices/stats/summary',
    write: false,
    expect: 'объект сводки'
  },
  {
    id: 'invoices.overdue',
    module: 'invoices',
    label: 'Просроченные счета',
    method: 'GET',
    path: '/api/invoices/overdue/list',
    write: false,
    expect: 'массив счетов'
  },
  {
    id: 'acts.stats',
    module: 'acts',
    label: 'Сводка по актам выполненных работ',
    method: 'GET',
    path: '/api/acts/stats/summary',
    write: false,
    expect: 'объект сводки'
  },

  // ═══ Просчёты (расширение) ═══════════════════════════════════════════════
  {
    id: 'estimates.calculation',
    module: 'estimates',
    label: 'Расчёт по просчёту: строки, часы, суммы',
    method: 'GET',
    path: '/api/estimates/:id/calculation',
    write: false,
    params: { id: 'ID просчёта' },
    expect: 'расчёт'
  },
  {
    id: 'estimates.ready-for-tkp',
    module: 'estimates',
    label: 'Просчёты, готовые к формированию ТКП',
    method: 'GET',
    path: '/api/estimates/ready-for-tkp',
    write: false,
    expect: 'массив просчётов'
  },

  // ═══ Телефония и разговоры ═══════════════════════════════════════════════
  // Расширенный скоуп заказчика: «телефония, разговоры, журнал, статистика».
  {
    id: 'telephony.calls',
    module: 'telephony',
    label: 'Журнал звонков: кто, когда, длительность, запись',
    method: 'GET',
    path: '/api/telephony/calls',
    write: false,
    expect: 'массив звонков'
  },
  {
    id: 'telephony.call',
    module: 'telephony',
    label: 'Один звонок: расшифровка разговора и анализ',
    method: 'GET',
    path: '/api/telephony/calls/:id',
    write: false,
    params: { id: 'ID звонка' },
    expect: 'объект звонка'
  },
  {
    id: 'telephony.client-review',
    module: 'telephony',
    label: 'Разбор звонков по клиентам: качество и замечания',
    method: 'GET',
    path: '/api/telephony/client-review',
    write: false,
    expect: 'массив разборов'
  },
  {
    id: 'telephony.status',
    module: 'telephony',
    label: 'Состояние телефонии: на связи ли станция',
    method: 'GET',
    path: '/api/telephony/status',
    write: false,
    expect: 'объект статуса'
  },
  {
    id: 'call-reports.dashboard',
    module: 'telephony',
    label: 'Сводка по звонкам: сколько, кому, результат',
    method: 'GET',
    path: '/api/call-reports/dashboard',
    write: false,
    expect: 'объект сводки'
  },
  {
    id: 'call-reports.schedule',
    module: 'telephony',
    label: 'Расписание обзвонов',
    method: 'GET',
    path: '/api/call-reports/schedule',
    write: false,
    expect: 'расписание'
  },

  // ═══ Офис: график и посещаемость ════════════════════════════════════════
  {
    id: 'office-attendance.day',
    module: 'office',
    label: 'Кто в офисе за день: приход, уход, опоздания',
    method: 'GET',
    path: '/api/office-attendance/day',
    write: false,
    params: { date: 'дата YYYY-MM-DD (необязательно)' },
    expect: 'табель за день'
  },
  {
    id: 'office-attendance.month',
    module: 'office',
    label: 'График офиса за месяц: дни, смены, отклонения',
    method: 'GET',
    path: '/api/office-attendance/month',
    write: false,
    params: { year: 'год', month: 'месяц' },
    expect: 'график за месяц'
  },
  {
    id: 'office-attendance.me',
    module: 'office',
    label: 'Мой график и отметки о посещении',
    method: 'GET',
    path: '/api/office-attendance/me',
    write: false,
    expect: 'мой табель'
  },
  {
    id: 'office-attendance.self-check',
    module: 'office',
    label: 'Самопроверка графика: расхождения в отметках',
    method: 'GET',
    path: '/api/office-attendance/self-check',
    write: false,
    expect: 'список расхождений'
  },

  // ═══ Журнал, статистика, аналитика руководителя ═════════════════════════
  {
    id: 'analytics.overview',
    module: 'analytics',
    label: 'Обзор для руководителя: тендеры, заявки, деньги',
    method: 'GET',
    path: '/api/director-analytics/overview',
    write: false,
    expect: 'объект обзора'
  },
  {
    id: 'analytics.tenders-by-status',
    module: 'analytics',
    label: 'Тендеры по статусам: сколько и на какую сумму',
    method: 'GET',
    path: '/api/director-analytics/tenders/by-status',
    write: false,
    expect: 'разбивка по статусам'
  },
  {
    id: 'analytics.applications-by-status',
    module: 'analytics',
    label: 'Заявки по статусам: воронка',
    method: 'GET',
    path: '/api/director-analytics/applications/by-status',
    write: false,
    expect: 'разбивка по статусам'
  },
  {
    id: 'analytics.customer',
    module: 'analytics',
    label: 'Аналитика по заказчику: история и суммы',
    method: 'GET',
    path: '/api/director-analytics/customer',
    write: false,
    params: { inn: 'ИНН или имя заказчика' },
    expect: 'аналитика заказчика'
  },
  {
    id: 'reports.dashboard',
    module: 'reports',
    label: 'Сводный отчёт: показатели компании',
    method: 'GET',
    path: '/api/reports/dashboard',
    write: false,
    expect: 'объект показателей'
  },
  {
    id: 'reports.monthly',
    module: 'reports',
    label: 'Месячный отчёт компании',
    method: 'GET',
    path: '/api/reports/monthly',
    write: false,
    params: { year: 'год', month: 'месяц' },
    expect: 'отчёт за месяц'
  },
  {
    id: 'reports.saved',
    module: 'reports',
    label: 'Сохранённые отчёты: что уже сформировано',
    method: 'GET',
    path: '/api/reports/saved',
    write: false,
    expect: 'массив отчётов'
  },
  {
    id: 'payroll.summary',
    module: 'payroll',
    label: 'Сводка по зарплате за месяц: ФОТ и выплаты',
    method: 'GET',
    path: '/api/payroll-dashboard/summary/:year/:month',
    write: false,
    params: { year: 'год', month: 'месяц' },
    expect: 'сводка ФОТ'
  },
  {
    id: 'payroll.cash-flow',
    module: 'payroll',
    label: 'Денежный поток по выплатам за месяц',
    method: 'GET',
    path: '/api/payroll-dashboard/cash-flow/:year/:month',
    write: false,
    params: { year: 'год', month: 'месяц' },
    expect: 'поток выплат'
  },

  // ═══ Документы (расширение) ══════════════════════════════════════════════
  {
    id: 'doc-registry.kpi',
    module: 'docs',
    label: 'Показатели реестра документов: сколько, чего не хватает',
    method: 'GET',
    path: '/api/doc-registry/kpi',
    write: false,
    expect: 'объект показателей'
  },
  {
    id: 'doc-registry.archive-years',
    module: 'docs',
    label: 'Годы архива документов',
    method: 'GET',
    path: '/api/doc-registry/archive/years',
    write: false,
    expect: 'массив годов'
  },
  {
    id: 'doc-registry.incoming-sf',
    module: 'docs',
    label: 'Входящие счета-фактуры, ожидающие разбора',
    method: 'GET',
    path: '/api/doc-registry/incoming-sf',
    write: false,
    expect: 'массив документов'
  },
  /*** Общая папка офиса (17.12.2026) ***/
  // \\192.168.22.10\WorkFolder. Доступна всем рабочим ролям; у Мимира есть
  // отдельные инструменты list_shared_drive / write_shared_file /
  // edit_shared_file, а в каталоге — адреса для crm_call (листинг, поиск).
  {
    id: 'shared-drive.list',
    module: 'shared-drive',
    label: 'Листинг папки в общей папке офиса',
    method: 'GET',
    path: '/api/shared-drive/list',
    write: false,
    params: { path: 'путь папки внутри общей папки (пусто — корень)' },
    expect: 'items[]: имя, размер, дата, признак папки'
  },
  {
    id: 'shared-drive.search',
    module: 'shared-drive',
    label: 'Поиск файла по имени по всему диску общей папки офиса',
    method: 'GET',
    path: '/api/shared-drive/search',
    write: false,
    params: {
      q: 'часть имени файла (минимум 2 символа)',
      ext: 'фильтр по расширению: pdf, docx, xlsx…',
      scope: 'папка, внутри которой искать',
      limit: 'сколько совпадений (до 300)'
    },
    expect: 'найденные пути в общей папке'
  },
  {
    id: 'shared-drive.index-state',
    module: 'shared-drive',
    label: 'Состояние индекса общей папки: сколько проиндексировано, идёт ли обход',
    method: 'GET',
    path: '/api/shared-drive/index/state',
    write: false,
    expect: 'running, indexed, scanned, finished_at'
  }
];

/**
 * Подставить значения в шаблон пути.
 *
 *   `:id` — сегмент пути (`/api/tenders/:id/rp-review`)
 *   `query` — параметры строки запроса (для GET/DELETE)
 *   `body` — тело запроса (для POST/PUT/PATCH)
 *
 * ── Почему body (16.12.2026) ─────────────────────────────────────────────
 * Раньше не-путевые параметры для write-адресов выбрасывались с пометкой
 * «уйдёт в тело», но тело собиралось ТОЛЬКО из `crm_call.body`. Модель,
 * звавшая `crm_call(id, params={decision, finalize})` по описанию из
 * `crm_discover`, отправляла `payload: undefined`, роут делал `save_draft`
 * вместо `finalize_reject` и отвечал 200. РП читал «закрыл», карточка
 * оставалась пустой (беседы 1275/1276, 16.12.2026).
 *
 * Теперь всё, что не ушло в путь, для не-GET уходит в `body`.
 *
 * @param {ManifestEntry} entry
 * @param {object} params
 * @returns {{path:string, query:object, body:object, missing:string[]}}
 */
function resolvePath(entry, params) {
  const p = params || {};
  const query = {};
  const body = {};
  const missing = [];

  const path = String(entry.path || '').replace(/:([a-z_][a-z0-9_]*)/gi, (_m, name) => {
    const v = p[name];
    if (v == null || v === '') { missing.push(name); return ':' + name; }
    return encodeURIComponent(String(v));
  });

  const template = String(entry.path || '');
  const method = String(entry.method || 'GET').toUpperCase();
  const takesBody = method !== 'GET' && method !== 'HEAD';
  Object.keys(p).forEach((k) => {
    if (template.includes(':' + k)) return;   // ушёл в путь
    if (p[k] == null || p[k] === '') return;
    if (takesBody) body[k] = p[k];
    else query[k] = p[k];
  });

  return { path, query, body, missing };
}

// ═══════════════════════════════════════════════════════════════════════════
// СЛИЯНИЕ ЯДРА И СГЕНЕРИРОВАННОГО КАТАЛОГА (16.12.2026)
// ═══════════════════════════════════════════════════════════════════════════
//
// ── Зачем два слоя ────────────────────────────────────────────────────────
// КАТАЛОГ (`mimir-crm-catalog.gen.js`) — все 1953 адреса бизнес-контура,
// сгенерированные из кода роутов. Обновляется командой
// `node tools/gen_mimir_manifest.js`.
//
// ЯДРО (`CORE` выше) — 64 адреса, проверенные на живом клоне: у них есть
// человеческие подписи, ограничения `roles`, описание `params` и `expect`.
// Их же использует `tests/mimir-access-matrix.test.js`.
//
// Слияние: ядро главнее (подпись и роли оттуда), а всё остальное берётся
// из каталога с автоматическим id вида `catalog.<module>.<slug>`.
//
// ── Почему при расхождении ЯДРА с кодом — исключение ──────────────────────
// Если записи ядра нет в каталоге (роут переименовали или удалили), то:
//   • молча выкинуть её нельзя — Мимир потеряет действие, и никто не заметит;
//   • оставить её тоже нельзя — модель будет звать несуществующий путь.
// Поэтому это ошибка загрузки: лучше упасть сразу и явно, чем тихо врать.

/** Путь + метод → id сгенерированной записи (стабильная форма). */
function catalogId(entry) {
  const slug = String(entry.method || 'get').toLowerCase() + ':'
    + String(entry.path || '').replace(/^\/api\//, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '');
  return 'catalog.' + entry.module + '.' + slug;
}

/** Загрузить сгенерированный каталог; отсутствие файла — не фатал. */
function loadCatalog() {
  try {
    const rows = require('./mimir-crm-catalog.gen');
    return Array.isArray(rows) ? rows : [];
  } catch (_) {
    return [];
  }
}

/** Построить слияние. */
function buildMerged() {
  const catalog = loadCatalog();
  const byKey = new Map();   // 'METHOD /path' → запись ядра
  for (const c of CORE) {
    if (c && c.method && c.path) byKey.set(c.method + ' ' + c.path, c);
  }

  const merged = [];
  const seen = new Set();

  // 1) Ядро — первым (подписи и роли).
  for (const c of CORE) {
    const key = c.method + ' ' + c.path;
    const existsInCatalog = catalog.length === 0
      || catalog.some((r) => r.method === c.method && r.path === c.path);
    if (!existsInCatalog) {
      // Явная ошибка: роут из ядра исчез из кода. Лучше упасть на загрузке.
      throw new Error('Mimir manifest: ядро ссылается на отсутствующий в коде адрес '
        + c.id + ' (' + c.method + ' ' + c.path + '). Обновите CORE или перегенерируйте каталог.');
    }
    merged.push(Object.assign({}, c, { core: true }));
    seen.add(key);
  }

  // 2) Остальные из каталога — с автоматическими подписями.
  for (const c of catalog) {
    const key = c.method + ' ' + c.path;
    if (seen.has(key)) continue;
    seen.add(key);
    const modLabel = String(c.module || 'crm');
    merged.push({
      id: catalogId(c),
      module: modLabel,
      label: c.method + ' ' + c.path,
      method: c.method,
      path: c.path,
      write: !!c.write,
      // service — сантехника: не действие, но вызвать можно (выгрузка/рендер).
      service: !!c.service,
      expect: c.method === 'GET' ? 'ответ API' : 'результат действия',
      core: false
    });
  }

  return merged;
}

let MANIFEST = [];
let MANIFEST_ERROR = null;
try {
  MANIFEST = buildMerged();
} catch (e) {
  MANIFEST_ERROR = e;
  // Бросаем на загрузке: молчаливая подмена «списка действий» хуже ошибки.
  throw e;
}

/** Группы модулей (ядро + каталог). */
const MODULES = Array.from(new Set(MANIFEST.map((m) => m.module)));

/** Найти запись по id. */
function getEntry(id) {
  return MANIFEST.find((m) => m.id === String(id)) || null;
}

/**
 * Найти запись по полноценному пути или по методу+пути.
 * Используется `crm_call` для адресов, которых нет в ядре.
 */
function findByPath(methodOrPath, maybePath) {
  const method = String(maybePath != null ? methodOrPath : 'GET').toUpperCase();
  const pathname = String(maybePath != null ? maybePath : methodOrPath || '');
  // Точное совпадение шаблона, затем — с подстановкой значений в :id.
  const exact = MANIFEST.find((m) => m.method === method && m.path === pathname);
  if (exact) return exact;
  const m2 = pathname.match(/^(.*?)(\?.*)?$/);
  const clean = m2 ? m2[1] : pathname;

  // Сопоставление с шаблонами: /api/tasks/42 ↔ /api/tasks/:id
  const segs = clean.split('/');
  return MANIFEST.find((m) => {
    if (m.method !== method) return false;
    const ms = String(m.path).split('/');
    if (ms.length !== segs.length) return false;
    return ms.every((seg, i) => seg.startsWith(':') || seg === segs[i]);
  }) || null;
}

/** Записи модуля (для crm_discover). */
function byModule(module) {
  const key = String(module || '');
  return MANIFEST.filter((m) => !key || m.module === key);
}

module.exports = {
  MANIFEST,
  CORE,
  MODULES,
  getEntry,
  findByPath,
  byModule,
  resolvePath,
  catalogId,
  // Для тестов: если ядро разошлось с кодом, ошибка уже выброшена при
  // загрузке; поле оставлено для диагностики.
  MANIFEST_ERROR
};

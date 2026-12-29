'use strict';
/**
 * mimir-tools-registry.js — реестр инструментов Мимира и проверка свежести.
 * ═══════════════════════════════════════════════════════════════════════════
 * Зачем реестр: агент устаревает молча. Инструмент есть в промпте, таблицу
 * переименовали — модель зовёт мёртвый инструмент и получает пустоту вместо
 * внятной ошибки. Поэтому у каждого инструмента явно записаны таблицы, а на
 * старте `checkFreshness` сверяет их с фактической схемой.
 *
 * Проверка двусторонняя:
 *   • missingTables  — инструмент объявлен, таблицы в БД нет (сломанный вызов);
 *   • orphanTables   — таблица есть, инструмента нет (агент «не видит» данные).
 *
 * Реестр ничего не исполняет. Это каталог + диагностика, не диспетчер.
 * ═══════════════════════════════════════════════════════════════════════════
 */

/** Дата, с которой реестр ведётся. */
const REGISTRY_SINCE = '2026-11-18';

/**
 * Служебные таблицы: инструменту они не нужны, в orphan-шум не идут.
 * Проверяются по полному имени в нижнем регистре.
 */
const SERVICE_TABLES = new Set([
  'migrations',
  'schema_migrations',
  'spatial_ref_sys',
  'sync_meta',
  'cron_locks',
  'audit_log',
]);

/** Префиксы служебных таблиц (системные каталоги, ORM-обвязка). */
const SERVICE_PREFIXES = ['pg_', 'sql_', 'knex_', 'sequelize', 'flyway_'];

/**
 * Каталог инструментов.
 *
 * `tables` — таблицы, которые инструмент читает или пишет. Пустой массив
 * означает «работает по схеме целиком» (описание схемы, произвольный SQL) —
 * такие инструменты покрытием не считаются и orphan-шум не создают.
 */
const TOOLS = [
  // ─── Работы и объекты ──────────────────────────────────────────────────
  {
    name: 'get_work',
    description: 'Карточка работы: номер, заказчик, объект, статус, сроки, РП, суммы.',
    tables: ['works', 'objects', 'customers', 'contracts'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'get_invoices',
    description: 'Счета по работе или заказчику: номера, даты, суммы, оплаты, остаток.',
    tables: ['invoices', 'invoice_payments'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'get_acts',
    description: 'Акты выполненных работ: номера, даты, суммы, привязка к договору.',
    tables: ['acts', 'contracts'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'get_customer',
    description: 'Карточка заказчика: реквизиты, контакты, объекты, договоры, история.',
    tables: ['customers', 'objects', 'contracts'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'enrich_customer',
    description: 'Дополнение карточки контрагента реквизитами из письма: ИНН, КПП, ОГРН, название, телефон, почта, адрес. Заполняет только пустые поля.',
    tables: ['customers', 'emails'],
    since: REGISTRY_SINCE,
  },

  // ─── Люди, бригады, табель ─────────────────────────────────────────────
  {
    name: 'get_crew',
    description: 'Состав бригады на объекте: кто закреплён, роли, даты, замены.',
    tables: ['employee_assignments', 'employees', 'sites'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'get_timesheet',
    description: 'Табель: часы по людям и дням (checkins completed; stages без cancelled/rejected), корректировки, разногласия.',
    tables: ['field_checkins', 'timesheet_corrections', 'timesheet_disputes', 'employee_assignments'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'get_history',
    description: 'История изменений по объекту/работе: аудит, сообщения, ревизии.',
    tables: ['audit_log', 'mimir_messages', 'mimir_conversations'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'get_employee_earnings',
    description: 'Заработок сотрудника: начисления, выплаты, ставки, период.',
    tables: ['worker_payments', 'payroll_items', 'employee_rates'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'get_fot',
    description: 'ФОТ за период: начисления, взносы, разрез по подразделениям и людям.',
    tables: ['official_salary_log', 'payroll_items', 'payroll_sheets', 'employee_rates'],
    since: REGISTRY_SINCE,
  },

  // ─── Переписка и документы ─────────────────────────────────────────────
  {
    name: 'get_correspondence',
    description: 'Переписка по заказчику или работе: письма, даты, вложения, темы.',
    tables: ['correspondence'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'list_documents',
    description: 'Перечень документов: имя, размер, роль, к чему привязан, есть ли текст.',
    tables: ['documents', 'doc_registry'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'read_file',
    description: 'Прочитать файл из каталога чата (source=doc|agent|chat + id, offset/limit) '
      + 'или документ объекта по имени. Длинный документ дочитывается по offset.',
    tables: ['documents', 'mimir_chat_files'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'search_files',
    description: 'Найти, в каком файле беседы встречается фраза/число: все источники '
      + '(документы объекта, созданные Мимиром, загруженные в чат), с адресом и смещением.',
    tables: ['mimir_chat_files', 'documents'],
    since: '15.12.2026',
  },
  {
    name: 'crm_discover',
    description: 'Каталог действий CRM помимо инструментов: закрыть анализ, задача, пропуск, '
      + 'график оплат, счета, касса, закупки. Чтение каталога.',
    tables: [],
    since: '15.12.2026',
  },
  {
    name: 'crm_call',
    description: 'Выполнить действие CRM от имени пользователя тем же путём, что кнопка в UI. '
      + 'Права проверяет сам роут; запись требует подтверждения РП.',
    tables: [],
    since: '15.12.2026',
  },
  {
    name: 'crm_manifest_check',
    description: 'Самопроверка каталога адресов CRM против живого роутера: что пропало.',
    tables: [],
    since: '16.12.2026',
  },
  {
    name: 'close_analysis',
    description: 'Закрыть анализ тендера тем же PUT, что кнопка «Закрыть анализ»; мёржит report_json и перечитывает карточку (факт: analysis_finalized_at).',
    tables: ['tender_rp_reviews', 'tender_analysis_checklists'],
    since: '16.12.2026',
  },
  {
    name: 'read_contract',
    description: 'Структурный контракт адреса CRM по коду роута: поля тела, роли, коды ошибок. Код в ответ не попадает. Только чтение.',
    tables: [],
    since: '16.12.2026',
  },
  {
    name: 'find_in_document',
    description: 'Найти фрагмент в документах по строке или регулярке с контекстом.',
    tables: ['documents', 'doc_registry'],
    since: REGISTRY_SINCE,
  },
  // ─── Правка, удаление и самопроверка карточки (04.12.2026) ──────────────
  // Сервис умел это давно (applyCrewPatch/applyVisitPatch — путь модалки),
  // но в чате инструментов не было: на «убери мастера» Мимир отвечал
  // отказом. Все пять пишущих — под подтверждением РП, verify_card_write
  // только читает.
  // ─── Доступ ко всей информации (решение 05.12.2026) ─────────────────────
  // «Мимир должен видеть все, сканы, текст, любые файлы... звонки, разговоры,
  // абсолютно все». До этого файлы вне `documents` были недостижимы: сканы
  // счетов, платёжки, вложения писем, записи звонков.
  {
    name: 'send_file',
    description: 'Отдать в чат любой существующий файл: счёт, платёжку, документ, вложение письма, '
      + 'запись разговора. Вызывай на «пришли счёт», «покажи платёжку», «скинь скан».',
    tables: ['payment_invoices', 'documents', 'doc_registry', 'email_attachments', 'call_history'],
    since: '2026-12-05',
    note: 'Не отвечать «нет доступа» — сначала искать файл этим инструментом.',
  },
  {
    name: 'list_files',
    description: 'Что есть на диске и в базе: папки uploads/ с числом файлов, сводка по источникам '
      + '(счета со сканом, платёжки, вложения писем). Вызывай прежде чем сказать «файла нет».',
    tables: ['payment_invoices', 'documents', 'doc_registry', 'email_attachments'],
    since: '2026-12-05',
  },
  {
    name: 'export_query_xlsx',
    description: 'SELECT → Excel на сервере (до 5000 строк) без прогона строк через модель. '
      + 'Вызывай на «выгрузи в Excel», «таблицу по пропускам/людям/тендерам».',
    tables: [],
    since: '2026-12-10',
    note: 'Вместо пагинации query_data + write_agent_file (класс бага conv 1267).',
  },
  {
    name: 'get_call',
    description: 'Карточка звонка: текст разговора (транскрипт), резюме ИИ, тональность, запись. '
      + 'Вызывай на «о чём говорили», «покажи расшифровку звонка».',
    tables: ['call_history'],
    since: '2026-12-05',
    note: 'Транскрипт отдаётся по конкретному id — в списке только длина.',
  },
  {
    name: 'get_chat',
    description: 'Переписка внутри CRM: кто что писал, когда, поиск по тексту. '
      + 'Вызывай на «покажи переписку», «что писали в чате».',
    tables: ['chat_messages', 'chats', 'users'],
    since: '2026-12-05',
  },
  {
    name: 'get_email',
    description: 'Почта: тема, от кого, текст письма, вложения. '
      + 'Вызывай на «покажи письмо», «найди письмо со счётом».',
    tables: ['emails', 'email_attachments'],
    since: '2026-12-05',
  },
  {
    name: 'get_payments',
    description: 'Платежи: сумма, статус, согласование, номер и дата ПП, есть ли файл счёта и платёжки. '
      + 'Вызывай на «покажи платёж», «что оплачено», «где оплачено без платёжки».',
    tables: ['payment_invoices'],
    since: '2026-12-05',
    note: 'Проверяет наличие файла на диске, а не только поле в базе.',
  },
  {
    name: 'get_cash',
    description: 'Касса: остатки у держателей, движения, корректировки. '
      + 'Вызывай на «сколько в кассе», «у кого деньги».',
    tables: [],
    since: '2026-12-05',
    note: 'Таблицы кассы определяются динамически по information_schema.',
  },
  {
    name: 'get_approvals',
    description: 'Что ждёт согласования: заявки на оплату, доступы к документам, отпуска, эскалации. '
      + 'Вызывай на «что на согласовании», «что висит», «кто ждёт директора».',
    tables: ['payment_invoices', 'doc_approval_grant', 'approval_escalation', 'office_vacation_approvals'],
    since: '2026-12-05',
  },
  {
    name: 'card_fields',    description: 'Показать поля карточки анализа: какие есть, какие обязательные, какие уже '
      + 'заполнены, а какие пустые. Только чтение. Вызывай ПЕРЕД заполнением карточки, '
      + 'чтобы видеть структуру и не выдумывать значения.',
    tables: ['tender_analysis_checklists'],
    since: '2026-12-04',
    note: 'required берётся из шаблона: обязательное без данных — вопрос РП, не догадка.',
  },
  {
    name: 'verify_card_write',
    description: 'Проверить, что реально легло в карточку: позиции, МТР с ценой/без, '
      + 'бригада, заезды, чек-лист, стадия. Только чтение — ничего не меняет. '
      + 'Вызывай после любой записи и перед отчётом РП «готово».',
    tables: ['tkp_quick_sessions', 'tender_analysis_checklists'],
    since: '2026-12-04',
    note: 'Числа берутся из БД, а не из ответа предыдущего вызова.',
  },
  {
    name: 'edit_crew',
    description: 'Изменить бригаду: добавить/убрать роль, число людей, смены, часы смены. '
      + 'Вызывай на «убери мастера», «добавь двух слесарей», «поставь 2 смены».',
    tables: ['tkp_quick_sessions'],
    since: '2026-12-04',
    note: 'Через applyCrewPatch — тот же путь, что у модалки карточки.',
  },
  {
    name: 'edit_visits',
    description: 'Изменить график заездов: периоды, режим (visits/continuous), число выездов. '
      + 'Вызывай на «сделай два заезда», «убери второй выезд».',
    tables: ['tkp_quick_sessions'],
    since: '2026-12-04',
    note: 'Через applyVisitPatch; пустой visits=[] убирает все заезды.',
  },
  {
    name: 'set_checklist_answer',
    description: 'Поставить или поправить ответ в карточке анализа тендера (q1..q10, tech1..). '
      + 'Вызывай на «ответь на q4 — работа плановая», «исправь бюджет».',
    tables: ['tender_analysis_checklists'],
    since: '2026-12-04',
    note: 'Ставит source=rp_manual — автозаполнение такой ответ не перетирает.',
  },
  {
    name: 'clear_checklist_answer',
    description: 'Убрать ответ из карточки анализа — пункт снова станет открытым вопросом. '
      + 'Вызывай на «убери этот ответ», «сбрось пункт q5».',
    tables: ['tender_analysis_checklists'],
    since: '2026-12-04',
    note: 'Удаляет ключ, а не пишет пустую строку.',
  },
  {
    name: 'undo_last',
    description: 'Откатить последнюю запись Мимира в карточку — ровно один шаг, не всё. '
      + 'Вызывай на «верни как было», «отмени последнее».',
    tables: ['tkp_quick_sessions'],
    since: '2026-12-04',
    note: 'Снимок предыдущего состояния берётся перед каждой записью (state._undo, 5 шт.).',
  },
  // ─── Склад, номенклатура, база цен (01.12.2026, этап 25) ────────────────
  // До этого дня таблицы склада и цен не были привязаны ни к одному
  // инструменту: checkFreshness писал «таблица без инструмента», а Мимир
  // на вопрос «сколько перчаток на складе» отвечал «не вижу данных».
  {
    name: 'search_products',
    description: 'Поиск товара в номенклатуре: остаток, единица, последняя цена, поставщик.',
    tables: ['products', 'stock', 'v_last_price_by_product'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'get_product',
    description: 'Карточка товара: остатки по складам, движения, история закупок.',
    tables: ['products', 'stock', 'stock_movements', 'price_records', 'warehouses', 'warehouse_locations'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'get_stock',
    description: 'Остатки на складе: что есть, сколько, где; режим «ниже минимума».',
    tables: ['products', 'stock', 'warehouses'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'search_market',
    description: 'Поиск по витрине склада: номенклатура (products) и единицы оборудования '
      + '(equipment) — наличие, склад, цена, паспорта, серийники.',
    tables: ['products', 'equipment', 'equipment_categories', 'warehouses', 'stock', 'market_passports', 'price_records'],
    since: '2026-12-17',
    note: 'Только чтение. Один инструмент на оба реестра — техника живёт в equipment, не в products.',
  },
  {
    name: 'get_price_history',
    description: 'История закупок по товару: поставщик, дата, цена, номер счёта.',
    tables: ['price_records', 'suppliers', 'products'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'get_procurement',
    description: 'Закупки в пути: что заказано, у кого, куда, когда придёт.',
    tables: ['procurement_items', 'procurement_requests', 'works', 'users'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'compare_prices',
    description: 'Сравнение наших цен с рынком и между поставщиками: минимум, максимум, разброс.',
    tables: ['price_records', 'suppliers', 'products'],
    since: REGISTRY_SINCE,
  },
  // Генерация картинок: файл на диск + дневной лимит. Таблица своя.
  {
    name: 'generate_image',
    description: 'Сгенерировать картинку через RouterAI и прислать в чат. Лимит 20/сутки.',
    tables: ['mimir_image_quota'],
    since: REGISTRY_SINCE,
  },

  // ─── Анализ и ТКП ───────────────────────────────────────────────────────
  {
    name: 'create_analysis_session',
    description: 'Создать сессию разбора по заявке или тендеру, если её нет.',
    tables: ['tkp_quick_sessions', 'tenders', 'pre_tender_requests'],
    since: REGISTRY_SINCE,
  },

  {
    name: 'get_analysis',
    description: 'Результат анализа тендера/работы: риски, замечания, оценки, рейтинг.',
    tables: ['estimate_calculation_data', 'ai_analysis_log', 'tender_rp_reviews'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'get_smeta',
    description: 'Смета: позиции, объёмы, расценки, итоги с НДС и без, блоки.',
    tables: ['estimates', 'estimate_calculation_data'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'get_tkp',
    description: 'ТКП: блоки, позиции, суммы, версии, статус согласования.',
    tables: ['tkp', 'tkp_blocks'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'patch_position',
      description: 'Изменить одну позицию сметы или ТКП: объём, цена, наименование.',
      tables: ['estimate_calculation_data', 'estimates', 'tkp_blocks'],
      since: REGISTRY_SINCE,
    },
    {
      name: 'patch_positions',
      description: 'Изменить несколько позиций ДВ за один вызов: объём, часы, люди, сутки, метод.',
      tables: ['tkp_quick_sessions'],
      since: REGISTRY_SINCE,
    },
  {
    name: 'run_calc',
    description: 'Пересчитать смету: часы, стоимость работ, наценка, итоги.',
    tables: ['estimate_calculation_data', 'estimates', 'work_norm_rates'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'preview_calc',
    description: 'What-if пересчёт сметы без записи: бригады/срок/смены/маржа → итоги.',
    tables: ['tkp_quick_sessions', 'work_norm_rates'],
    since: '2026-12-03',
    note: 'Пакет G: только чтение, не в WRITE_TOOLS. Закрепление — run_calc / edit_finance.',
  },
  {
    name: 'diff_customer_xlsx',
    description: 'Сверка xlsx/csv заказчика с позициями ДВ: extra/missing/unit/volume.',
    tables: ['tkp_quick_sessions', 'documents'],
    since: '2026-12-03',
    note: 'Пакет H: только чтение через ExcelJS. Строки не выдумываются.',
  },
  {
    name: 'run_analysis',
    description: 'Запустить анализ документов и вернуть структурированные находки.',
    tables: [],
    since: REGISTRY_SINCE,
    note: 'Работает через агентов анализа; пишет артефакт, схему БД напрямую не читает.',
  },

  // ─── Данные и схема ────────────────────────────────────────────────────
  {
    name: 'describe_schema',
    description: 'Показать структуру таблиц: колонки, типы, ключи, комментарии.',
    tables: [],
    since: REGISTRY_SINCE,
    note: 'Читает information_schema, покрытием бизнес-таблиц не считается.',
  },
  {
    name: 'query_data',
    description: 'Произвольный SELECT по БД с ограничением строк и таймаутом.',
    tables: [],
    since: REGISTRY_SINCE,
    note: 'Универсальный доступ: любые таблицы, поэтому покрытие не заявляет.',
  },
  {
    name: 'ask_options',
    description: 'Уточняющий вопрос РП карточкой с вариантами (2-7) и полем «свой вариант». '
      + 'Возвращает структуру, клиент рисует карточку; ответ РП уходит следующим сообщением.',
    tables: [],
    since: '2026-12-02',
    note: 'Только формирует вопрос — в БД не пишет, подтверждения не требует.',
  },

  // ─── Финансы ───────────────────────────────────────────────────────────
  {
    name: 'edit_finance',
    description: 'Правка финансовой записи: счёт, оплата, акт, поступление.',
    tables: ['invoices', 'invoice_payments', 'acts', 'incomes'],
    since: REGISTRY_SINCE,
  },

  // ─── Артефакты и исходящие ─────────────────────────────────────────────
  {
    name: 'attach_to_card',
    description: 'Прикрепить документ к карточке работы, заказчика или тендера.',
    tables: ['documents', 'doc_registry'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'make_tkp',
    description: 'Сформировать ТКП из просчёта и сохранить как документ.',
    tables: ['tkp', 'tkp_blocks', 'mimir_artifacts'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'list_tkp',
    description: 'Список ТКП тендера для выбора: статус, суммы, PDF, автор.',
    tables: ['tkp', 'users'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'open_tkp',
    description: 'Открыть ТКП по id: реквизиты, суммы, адрес готового PDF.',
    tables: ['tkp'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'edit_tkp',
    description: 'Править черновик ТКП: тексты, скидка, срок, позиции из просчёта.',
    tables: ['tkp', 'tender_rp_reviews'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'send_tkp',
    description: 'Отправить ТКП заказчику по почте с PDF во вложении.',
    tables: ['tkp', 'tenders', 'emails', 'email_attachments', 'notifications'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'preview_tkp',
    description: 'Показать предпросмотр ТКП без сохранения.',
    tables: ['tkp', 'tkp_blocks'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'make_excel',
    description: 'Выгрузить таблицу в XLSX и положить в артефакты.',
    tables: ['mimir_artifacts'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'make_report',
    description: 'Собрать отчёт по шаблону и сохранить в список отчётов.',
    tables: ['saved_reports', 'mimir_artifacts'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'send_letter',
    description: 'Отправить письмо заказчику или подрядчику, поставить в очередь.',
    tables: ['email_queue', 'correspondence'],
    since: REGISTRY_SINCE,
  },
  {
    name: 'make_obs_letter',
    description: 'Письмо ОБС к счёту: основание платежа через отдельный банковский счёт.',
    tables: ['doc_registry', 'correspondence', 'obs_accounts',
      'subcontract_agreements', 'payment_invoices', 'settings'],
    since: '2026-11-23',
    note: 'Этап 0р: через obs-letter-registry.saveObsLetter — номер, лимит, Word и PDF '
      + 'в одной транзакции. Контур и договор меняет только BUH/ADMIN.',
  },
  // ── Этап 0л: файлы агента. Таблиц почти не касаются (работа с диском),
  // кроме привязки к карточке — она идёт через documents/manual_documents.
  {
    name: 'list_dir',
    description: 'Список файлов в рабочей папке агента agent_files/{user_id}.',
    tables: [],
    since: '2026-11-23',
    note: 'Этап 0л: только диск, БД не трогает. Песочница agent-files.safePath.',
  },
  {
    name: 'glob',
    description: 'Поиск файлов по маске в рабочей папке агента.',
    tables: [],
    since: '2026-11-23',
    note: 'Этап 0л: обход ограничен 2000 файлов.',
  },
  {
    name: 'grep',
    description: 'Поиск текста в файлах рабочей папки агента.',
    tables: [],
    since: '2026-11-23',
    note: 'Этап 0л: только текстовые форматы, до 5 МБ на файл.',
  },
  {
    name: 'read_agent_file',
    description: 'Чтение файла из рабочей папки агента.',
    tables: [],
    since: '2026-11-23',
    note: 'Этап 0л: бинарные отдают только сведения, не текст.',
  },
  {
    name: 'write_agent_file',
    description: 'Создание файла в рабочей папке (txt/csv/md/json/html/xml/xlsx/docx/pdf).',
    tables: [],
    since: '2026-11-23',
    note: 'Этап 0л: xlsx через ExcelJS (шапка, автоширина, заморозка). Лимит 50 МБ, 500 файлов.',
  },
  {
    name: 'edit_agent_file',
    description: 'Точечная правка текстового файла агента: find+replace или append.',
    tables: [],
    since: '2026-11-23',
    note: 'Этап 0л: бинарные не правятся — пересоздание через write_agent_file.',
  },
  {
    name: 'delete_agent_file',
    description: 'Удаление файла агента — в корзину .trash, не насовсем.',
    tables: [],
    since: '2026-11-23',
    note: 'Этап 0л: корзина не считается в лимите файлов.',
  },
  {
    name: 'move_agent_file',
    description: 'Переименование и перемещение файла агента.',
    tables: [],
    since: '2026-11-23',
    note: 'Этап 0л: не перезаписывает существующий файл.',
  },
  {
    name: 'attach_agent_file',
    description: 'Приложить файл агента к карточке тендера или заявки.',
    tables: ['documents', 'pre_tender_requests'],
    since: '2026-11-23',
    note: 'Этап 0л: через document-generator.saveDocumentsForEntity + assertObjectAccess.',
  },
  {
    name: 'make_report_any',
    description: 'Произвольный отчёт Excel/Word по любым данным CRM, до 5000 строк.',
    tables: ['tenders', 'works', 'pre_tender_requests', 'invoices', 'customers', 'estimates'],
    since: '2026-11-23',
    note: 'Этап 0н: только полный доступ (HEAD_TO/HEAD_PM/BUH/директора/ADMIN). '
      + 'Excel — живые формулы SUBTOTAL, заморозка шапки, автофильтр.',
  },
  // ── Этапы 1–3: паритет с модалками. Все пишут в tkp_quick_sessions.stage_state.
  {
    name: 'add_position',
    description: 'Добавить позицию в ведомость объёмов.',
    tables: ['tkp_quick_sessions'],
    since: '2026-11-23',
    note: 'Этап 1: id считаем сами (p<N>), как нумерует интерфейс.',
  },
  {
    name: 'delete_position',
    description: 'Удалить позицию из ведомости объёмов (необратимо).',
    tables: ['tkp_quick_sessions'],
    since: '2026-11-23',
    note: 'Этап 1: резолвер id как у patch_position (p1, «1», имя).',
  },
  {
    name: 'delete_positions',
    description: 'Удалить несколько позиций ведомости за один вызов (одна карточка подтверждения).',
    tables: ['tkp_quick_sessions'],
    since: '2026-12-07',
    note: 'Жалоба: «удали все лишние» шло по одной карточке на строку, и на 20 строках РП сдавался. '
      + 'Режимы position_ids / keep_position_ids / keep_first_n, взаимоисключающие. Один saveStage.',
  },
  {
    name: 'set_positions',
    description: 'Заменить ведомость объёмов целиком новым списком (одна карточка).',
    tables: ['tkp_quick_sessions'],
    since: '2026-12-07',
    note: 'Жалоба: «перезапиши ДВ по спецификации» нечем было сделать — только удалять и добавлять по одной. '
      + 'Режимы replace / merge_by_name. При replace снимает calc, plan и visit_plan: они ссылаются на ушедшие id.',
  },
  {
    name: 'answer_gap',
    description: 'Закрыть пробел анализа ответом или пропуском.',
    tables: ['tkp_quick_sessions'],
    since: '2026-11-23',
    note: 'Этап 1: resolveGap/waiveGap из mimir-tender-stages, как роут /stage/answer.',
  },
  {
    name: 'edit_mtr',
    description: 'Изменить строку МТР: наименование, количество, цену, единицу.',
    tables: ['tkp_quick_sessions'],
    since: '2026-11-23',
    note: 'Этап 1: русские ключи переводятся, сумма строки пересчитывается.',
  },
  {
    name: 'edit_plan',
    description: 'Изменить план: бригады, срок, смены, окно дат.',
    tables: ['tkp_quick_sessions'],
    since: '2026-11-23',
    note: 'Этап 1: calc_plan через normalizeState + saveStage.',
  },
  {
    name: 'finalize_calc',
    description: 'Финализировать просчёт (необратимо): цена зафиксирована.',
    tables: ['tkp_quick_sessions'],
    since: '2026-11-23',
    note: 'Этап 1: отказ без сметы и при блокирующих пробелах.',
  },
  {
    name: 'edit_estimate',
    description: 'Править строку сметы: patch / add / delete, итоги пересчитываются.',
    tables: ['tkp_quick_sessions'],
    since: '2026-11-23',
    note: 'Этап 1: НДС по ставке сметы; cost не трогаем (не выдумываем себестоимость).',
  },
  // ── Этап 2: средние возможности
  {
    name: 'remove_mtr',
    description: 'Убрать материал из МТР (помечаем removed_by_rp, не удаляем).',
    tables: ['tkp_quick_sessions'],
    since: '2026-11-23',
    note: 'Этап 2: помечаем, а не вырезаем — история причины сохраняется.',
  },
  {
    name: 'expert_norms',
    description: 'Подобрать нормы для позиций ДВ без часов из справочника.',
    tables: ['work_norm_rates', 'tkp_quick_sessions'],
    since: '2026-11-23',
    note: 'Этап 2: только черновики, утверждает apply_expert_norm.',
  },
  {
    name: 'apply_expert_norm',
    description: 'Утвердить экспертный черновик нормы — пойдёт в расчёт.',
    tables: ['work_norm_rates'],
    since: '2026-11-23',
    note: 'Этап 2: status=expert_approved.',
  },
  {
    name: 'request_docs',
    description: 'Запросить документы у ТО письмом (реальная отправка).',
    tables: ['tkp_quick_sessions', 'settings'],
    since: '2026-11-23',
    note: 'Этап 2: адресат из settings.to_requests_email или явно; факт в stage_state.',
  },
  {
    name: 'cancel_analysis',
    description: 'Отменить идущий анализ (через analyze-job.cancelAnalyze).',
    tables: ['tkp_quick_sessions'],
    since: '2026-11-23',
    note: 'Этап 2: cancelled=false — не ошибка, анализ уже закончился.',
  },
  {
    name: 'save_to_card',
    description: 'Сохранить в карточку: заметка РП или указание, каким файлом сохранять. '
      + 'Вызывай на «сохрани в карточку», «запиши заметку», после закрытого анализа — с kind=calc.',
    tables: ['tkp_quick_sessions', 'documents'],
    since: '2026-11-23',
    note: 'Этап 2: comment → rp_notes[]; analysis/calc → подсказка make_excel/make_report. '
      + '04.12.2026: kind=calc проходит гейт стадии (смета только после анализа).',
  },
  {
    name: 'approve_all',
    description: 'Одобрить все позиции ДВ, пропустив те, где есть проблемы.',
    tables: ['tkp_quick_sessions'],
    since: '2026-11-23',
    note: 'Этап 2: позиции без объёма НЕ одобряются — иначе пустота станет «проверенной».',
  },
  // ── Этап 3: низкие возможности
  {
    name: 'refine_file',
    description: 'Дозаполнить ДВ уточнением: текст дописывается в ТЗ сессии.',
    tables: ['tkp_quick_sessions'],
    since: '2026-11-23',
    note: 'Этап 3: только запись уточнения, пересборка — через run_analysis '
      + '(вложенный вызов модели внутри хода не делаем).',
  },
  {
    name: 'reset_stage',
    description: 'Сбросить сессию на этап, очистив состояние (необратимо).',
    tables: ['tkp_quick_sessions'],
    since: '2026-11-23',
    note: 'Этап 3: в ответе перечислено, сколько позиций/пробелов/смет потеряно.',
  },
  {
    name: 'delete_session',
    description: 'Убрать сессию из работы: status=abandoned, строка не удаляется.',
    tables: ['tkp_quick_sessions'],
    since: '2026-11-23',
    note: 'Этап 3: физическое удаление сломало бы ссылки документов и писем.',
  },
  {
    name: 'list_forms',
    description: 'Найти формы заявки (Word/Excel) в документах тендера.',
    tables: ['documents', 'tenders'],
    since: '2026-11-23',
    note: 'Этап 0ц: фильтр по имени файла (форма/заявка/анкета/согласие).',
  },
  {
    name: 'analyze_form',
    description: 'Разобрать форму: какие поля есть и что заполнится автоматически.',
    tables: ['documents', 'tenders', 'settings'],
    since: '2026-11-23',
    note: 'Только чтение. Реквизиты — settings.company_profile.',
  },
  {
    name: 'fill_form',
    description: 'Заполнить форму заказчика и сохранить в карточку.',
    tables: ['documents', 'tenders', 'settings'],
    since: '2026-11-23',
    note: 'Пишет файл через saveDocumentsForEntity — тот же путь, что у смет.',
  },
  {
    name: 'attach_filled_form',
    description: 'Приложить готовый файл формы к карточке тендера или заявки.',
    tables: ['documents', 'pre_tender_requests'],
    since: '2026-11-23',
    note: 'Обёртка над attach_to_card: дедуп по пути, FK на документ.',
  },
  {
    name: 'web_search',
    description: 'Поиск в интернете: методики, поставщики, нормативы, цены.',
    tables: [],
    since: REGISTRY_SINCE,
    note: 'Внешний источник, БД не использует.',
  },

  // ── Пакет I: допуска / готовность / звонки (03.12.2026) ────────────────
  {
    name: 'get_permits',
    description: 'Допуска бригады, заявки на оформление и наряды-допуски (НД) по работе/тендеру.',
    tables: [
      'work_permit_requirements', 'employee_permits', 'permit_types',
      'permit_applications', 'permit_application_items', 'nd_permits',
      'nd_permit_crew', 'employee_assignments', 'employees', 'works',
    ],
    since: '2026-12-03',
  },
  {
    name: 'check_crew_ready',
    description: 'Готовность бригады к выезду: обязательные допуска, readiness_status, открытые НД.',
    tables: [
      'work_permit_requirements', 'employee_permits', 'permit_types',
      'employee_assignments', 'employees', 'nd_permits', 'works',
    ],
    since: '2026-12-03',
  },
  {
    name: 'get_call_summary',
    description: 'Сводка звонков call_history по ИНН клиента или заказчику работы/тендера.',
    tables: ['call_history', 'works', 'tenders'],
    since: '2026-12-03',
  },

  // ── Пакет J: склад WRITE (03.12.2026) ──────────────────────────────────
  {
    name: 'reserve_stock',
    description: 'Резерв МТР под работу: stock.reserved_qty + stock_reservations.',
    tables: ['stock', 'stock_reservations', 'stock_movements', 'products', 'warehouses', 'works'],
    since: '2026-12-03',
    note: 'WRITE: путь stock-ops.reserveStock, как POST /api/stock/reserve.',
  },
  {
    name: 'issue_stock',
    description: 'Выдача МТР на работу: расход stock + stock_movements issue.',
    tables: ['stock', 'stock_movements', 'products', 'warehouses', 'works'],
    since: '2026-12-03',
    note: 'WRITE: applyDelta+logMove как POST /api/stock/issue, respectReserved.',
  },
  // ─── Мимир Live: показ на экране (добавлено в реестр 07.12.2026) ────────
  // Инструмент существовал в TOOLS, но не был описан в реестре: тест
  // «реестр == определения» падал, и `checkFreshness` не знал, какие
  // таблицы он трогает. Сам инструмент работает с голосовым режимом.
  {
    name: 'show_preview',
    description: 'Показать директору что-то на экране Мимир Live: таблицу, смету, отчёт, файл. '
      + 'Вызывай, когда просят ПОКАЗАТЬ, а не назвать цифру. В голосовом чате — один раз на запрос.',
    tables: [],
    since: '2026-12-07',
    note: 'Только экран: данные достаются обычными инструментами, здесь передаётся готовый блок.',
  },
  // ─── Глубокий анализ L1/L2/L3 (18.12.2026) ──────────────────────────────
  {
    name: 'research_plan',
    description: 'План глубокого анализа: цель и чек-лист в mimir_research_state.',
    tables: ['mimir_research_state'],
    since: '2026-12-18',
    note: 'Не WRITE: внутренняя память агента, без подтверждения РП.',
  },
  {
    name: 'research_note',
    description: 'Заметка в конспект анализа + опционально закрытие пункта чек-листа.',
    tables: ['mimir_research_state'],
    since: '2026-12-18',
    note: 'Не WRITE.',
  },
  {
    name: 'research_status',
    description: 'Статус чек-листа и заметок исследования.',
    tables: ['mimir_research_state'],
    since: '2026-12-18',
    note: 'Только чтение.',
  },
  {
    name: 'research_finish',
    description: 'Закрыть исследование с вердиктом.',
    tables: ['mimir_research_state'],
    since: '2026-12-18',
    note: 'Не WRITE CRM-данных.',
  },
  {
    name: 'load_skill',
    description: 'Загрузить скил из templates/mimir-skills или правило verify-gate.',
    tables: [],
    since: '2026-12-18',
    note: 'Чтение файлов шаблонов, без записи.',
  },
  {
    name: 'calc_check',
    description: 'Проверка арифметики в целых копейках: себестоимость тендера (единая формула), '
      + 'суммы строк, выражения/равенства. Только чтение.',
    tables: [],
    since: '2026-12-20',
    note: 'D-580 (WP2-2.3): единая tender-cost-formula.js; не WRITE.',
  },
  {
    name: 'search_employees',
    description: 'Поиск сотрудника по ФИО или должности (для голоса и чата).',
    tables: ['employees'],
    since: '2026-12-20',
    note: 'D-580 (WP3-3.2): mimir-people.js; только чтение.',
  },
  {
    name: 'get_employee',
    description: 'Карточка сотрудника по id: ФИО, должность, контакты, статус.',
    tables: ['employees'],
    since: '2026-12-20',
    note: 'D-580 (WP3-3.2): только чтение.',
  },
  {
    name: 'get_user_activity',
    description: 'Активность пользователя: источника в БД нет — честный ответ «не ведётся».',
    tables: [],
    since: '2026-12-20',
    note: 'D-580 (WP3-3.2): без выдуманных счётчиков.',
  },
  {
    name: 'get_office_schedule',
    description: 'Кто был в офисе / статусы графика офиса и часы по СКУД за дату (по умолчанию сегодня МСК).',
    tables: ['staff_plan', 'office_hours_daily', 'office_presence_flags', 'staff', 'users', 'works'],
    since: '2026-12-26',
    note: 'Олав/Мимир (26.12): один вызов вместо describe_schema → query_data; права — модуль office_schedule.',
  },
  // ─── D-580 (WP7): личная память между чатами ────────────────────────────
  {
    name: 'remember',
    description: 'Запомнить устойчивый факт/предпочтение/правило пользователя между чатами.',
    tables: ['mimir_user_memory', 'mimir_user_instructions', 'mimir_memory_audit'],
    since: '2026-12-20',
    note: 'WP7: mimir-memory.js; только своя память; не WRITE-карточка.',
  },
  {
    name: 'recall_memory',
    description: 'Найти в личной памяти пользователя факты по запросу.',
    tables: ['mimir_user_memory'],
    since: '2026-12-20',
    note: 'WP7: только чтение.',
  },
  {
    name: 'forget',
    description: 'Забыть факт из личной памяти пользователя по id.',
    tables: ['mimir_user_memory', 'mimir_memory_audit'],
    since: '2026-12-20',
    note: 'WP7: только своя память.',
  },
  // ─── D-580 (WP8): субагенты чата (не Conductor) ──────────────────────────
  {
    name: 'spawn_agent',
    description: 'Запустить субагента с изолированным контекстом и только read-инструментами.',
    tables: ['mimir_chat_subagents'],
    since: '2026-12-20',
    note: 'WP8: mimir-subagents.js; свой семафор; не WRITE.',
  },
  {
    name: 'wait_agent',
    description: 'Дождаться субагента(ов) и вернуть summary/facts/sources/gaps.',
    tables: ['mimir_chat_subagents'],
    since: '2026-12-20',
    note: 'WP8: только чтение.',
  },
  {
    name: 'send_to_agent',
    description: 'Отправить уточнение работающему субагенту (Steer).',
    tables: ['mimir_chat_subagents'],
    since: '2026-12-20',
    note: 'WP8: не WRITE.',
  },
  {
    name: 'list_agents',
    description: 'Список субагентов текущей беседы (статусы, результаты).',
    tables: ['mimir_chat_subagents'],
    since: '2026-12-20',
    note: 'WP8: только чтение.',
  },
  // ─── D-580 (WP10): глубокий интернет-ресёрч ──────────────────────────────
  {
    name: 'web_search_multi',
    description: 'Батч-поиск в интернете (3–8 запросов) → список источников {title,url,snippet,domain}.',
    tables: [],
    since: '2026-12-20',
    note: 'WP10: mimir-web-search.js; только чтение.',
  },
  {
    name: 'web_fetch',
    description: 'Реально прочитать веб-страницу/PDF по URL (HTML→text, SSRF-guard, robots, кэш).',
    tables: [],
    since: '2026-12-20',
    note: 'WP10: mimir-web-fetch.js; только чтение.',
  },
  {
    name: 'start_research',
    description: 'Запустить фоновое задание глубокого ресёрча (20–30 мин, десятки источников, отчёт).',
    tables: ['mimir_research_jobs', 'mimir_web_sources'],
    since: '2026-12-20',
    note: 'WP10: mimir-research-job.js; не WRITE-карточка.',
  },
  {
    name: 'research_job_status',
    description: 'Статус/прогресс/отчёт задания глубокого ресёрча.',
    tables: ['mimir_research_jobs', 'mimir_web_sources'],
    since: '2026-12-20',
    note: 'WP10: только чтение.',
  },
  {
    name: 'cancel_research',
    description: 'Отменить задание глубокого ресёрча.',
    tables: ['mimir_research_jobs'],
    since: '2026-12-20',
    note: 'WP10: управление своим заданием.',
  },
  // ─── Общая папка офиса (17.12.2026) ─────────────────────────────────────
  // \\192.168.22.10\WorkFolder, доступна всем рабочим ролям. Таблица
  // shared_drive_index (V569) используется поиском list_shared_drive(query).
  {
    name: 'list_shared_drive',
    description: 'Содержимое общей папки офиса (листинг папки) или поиск файла по всему диску '
      + 'по имени через индекс shared_drive_index. Только чтение.',
    tables: ['shared_drive_index'],
    since: '2026-12-17',
    note: 'Листинг через SMB-мост, поиск — ILIKE по индексу V569. Доступна всем рабочим ролям.',
  },
  {
    name: 'write_shared_file',
    description: 'Создать или перезаписать файл в общей папке офиса (txt/csv/xlsx/docx/pdf и др.).',
    tables: [],
    since: '2026-12-17',
    note: 'WRITE: shared-drive-ops.writeFile, jail shared-drive-fs, копия .bak при перезаписи.',
  },
  {
    name: 'edit_shared_file',
    description: 'Изменить файл в общей папке: docx/xlsx (office-edit: find/replace, cell, cells, range+values), текст, PDF; source=upload_path — xlsx из карточки/чата (копия в рабочей папке).',
    tables: [],
    since: '2026-12-17',
    note: 'WRITE: shared-drive-ops.editFile, jail shared-drive-fs, копия .bak перед правкой; upload_path — editUploadedXlsx (оригинал не меняется).',
  },
  // ─── ФСНБ / ФГИС ЦС (27.12.2026) ─────────────────────────────────────────
  {
    name: 'fsnb_lookup',
    description: 'ФСНБ: поиск норм, норма по шифру, resolve устаревшего шифра, состав ресурсов, список баз.',
    tables: [],
    since: '2026-12-27',
    note: 'read-only python3-прослойка (fsnb_bridge.py, mimir-fsnb.js), базы /opt/fsnb/data; проверка шифров ГЭСН/ФЕР. Выборки во внешних базах, таблиц CRM не читает.',
  },
  {
    name: 'fsnb_index_get',
    description: 'Индексы и сметные цены ФГИС ЦС (Минстрой России): ценовые зоны, периоды, индексы (base_price × index_value).',
    tables: [],
    since: '2026-12-27',
    note: 'read-only python3-прослойка, indices.sqlite в /opt/fsnb/data; атрибуция ФГИС ЦС обязательна. Таблиц CRM не читает.',
  },
];

/**
 * Служебная таблица или нет.
 *
 * @param {string} table — имя таблицы
 * @returns {boolean} true — служебная, в orphan не попадает
 */
function _isServiceTable(table) {
  const t = String(table || '').toLowerCase();
  if (!t) return true;
  if (SERVICE_TABLES.has(t)) return true;
  return SERVICE_PREFIXES.some((p) => t.startsWith(p));
}

/**
 * Выполнить запрос через переданный доступ к БД.
 *
 * Поддержаны три формы: объект `{ query }` (наш `db`), голая функция
 * `query(sql, params)` и pg-клиент с `.query`.
 *
 * @param {Object|Function} db — доступ к БД
 * @param {string} sql — запрос
 * @returns {Promise<Array>} строки
 */
async function _runQuery(db, sql) {
  if (!db) throw new Error('checkFreshness: доступ к БД не передан');
  if (typeof db === 'function') {
    const res = await db(sql);
    return (res && res.rows) || [];
  }
  if (typeof db.query === 'function') {
    const res = await db.query(sql);
    return (res && res.rows) || [];
  }
  throw new Error('checkFreshness: у объекта нет метода query');
}

/**
 * Проверить, что реестр соответствует фактической схеме БД.
 *
 * Запускается один раз при старте. Не бросает исключение: падение проверки
 * не должно останавливать сервис, поэтому ошибка возвращается в `warnings`.
 *
 * @param {Object|Function} db — `require('./db')`, функция или pg-клиент
 * @returns {Promise<{ok: boolean, missingTables: string[], orphanTables: string[], warnings: string[]}>} отчёт
 */
async function checkFreshness(db) {
  const missingTables = [];
  const orphanTables = [];
  const warnings = [];

  const declared = new Set();
  for (const tool of TOOLS) {
    for (const t of tool.tables || []) declared.add(String(t).toLowerCase());
  }

  let rows;
  try {
    // VIEW нужны: search_products держит v_last_price_by_product.
    // Только BASE TABLE давал ложный missingTables на живом VIEW (пакет F).
    rows = await _runQuery(db,
      "SELECT table_name FROM information_schema.tables "
      + "WHERE table_schema = 'public' "
      + "AND table_type IN ('BASE TABLE', 'VIEW') "
      + 'ORDER BY table_name');
  } catch (err) {
    const msg = 'не удалось прочитать схему: ' + ((err && err.message) || err);
    warnings.push(msg);
    console.warn('[mimir-tools] ' + msg);
    return { ok: false, missingTables, orphanTables, warnings };
  }

  const existing = new Set(
    (Array.isArray(rows) ? rows : [])
      .map((r) => String((r && (r.table_name || r.tableName)) || '').toLowerCase())
      .filter(Boolean)
  );

  if (!existing.size) {
    const msg = 'схема пуста или information_schema недоступна';
    warnings.push(msg);
    console.warn('[mimir-tools] ' + msg);
    return { ok: false, missingTables, orphanTables, warnings };
  }

  // Инструмент объявлен, а таблицы нет — вызов сломается.
  for (const tool of TOOLS) {
    for (const t of tool.tables || []) {
      const name = String(t).toLowerCase();
      if (!existing.has(name) && !missingTables.includes(name)) {
        missingTables.push(name);
        const msg = 'инструмент ' + tool.name + ': таблицы ' + name + ' нет в БД';
        warnings.push(msg);
        console.warn('[mimir-tools] ' + msg);
      }
    }
  }

  // Таблица есть, инструмента нет — агент её «не видит».
  for (const name of existing) {
    if (declared.has(name) || _isServiceTable(name)) continue;
    orphanTables.push(name);
  }
  orphanTables.sort();

  if (orphanTables.length) {
    const head = orphanTables.slice(0, 15).join(', ');
    const tail = orphanTables.length > 15
      ? ' и ещё ' + (orphanTables.length - 15)
      : '';
    const msg = 'таблиц без инструмента: ' + orphanTables.length + ' (' + head + tail + ')';
    warnings.push(msg);
    console.warn('[mimir-tools] ' + msg);
  }

  if (!missingTables.length && !orphanTables.length) {
    console.log('[mimir-tools] реестр свежий: ' + TOOLS.length + ' инструментов, '
      + existing.size + ' таблиц');
  }

  return {
    ok: missingTables.length === 0,
    missingTables,
    orphanTables,
    warnings,
  };
}

/**
 * Список инструментов для системного промпта модели.
 *
 * Отдаёт имя и описание; таблицы и примечания идут рядом, чтобы вызывающий
 * код мог собрать как короткий список, так и подробную карту.
 *
 * @returns {Array<{name: string, description: string, tables: string[], note?: string}>} каталог
 */
function getToolList() {
  return TOOLS.map((t) => {
    const item = {
      name: t.name,
      description: t.description,
      tables: (t.tables || []).slice(),
    };
    if (t.note) item.note = t.note;
    return item;
  });
}

module.exports = {
  TOOLS,
  checkFreshness,
  getToolList,
};

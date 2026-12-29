/**
 * mimir_stream_names.js — человеческие названия шагов Мимира.
 *
 * ── Зачем отдельный файл ──────────────────────────────────────────────────
 * В ленте чата РП видит не `make_report_any`, а «Собираю отчёт». Один и тот
 * же словарь нужен десктопу и мобильному, поэтому он вынесен из обоих.
 *
 * ── Формат строки действия ────────────────────────────────────────────────
 * Как у Cursor: глагол в прошедшем + объект. «Прочитал 4 документа»,
 * «Искал в номенклатуре: перчатки», «Собрал отчёт». Без английских слов.
 */
(function () {
  'use strict';

  /** Имя инструмента → что он делает. Глагол в первом лице, процесс. */
  var ACTIONS = {
    // чтение объекта
    get_analysis: 'Смотрю разбор',
    get_smeta: 'Смотрю смету',
    get_dv: 'Смотрю ведомость объёмов',
    get_plan: 'Смотрю план работ',
    get_mtr: 'Смотрю материалы и технику',
    get_finance: 'Смотрю финансы',
    get_crew: 'Смотрю состав бригады',
    get_estimate: 'Смотрю просчёт',
    get_invoices: 'Смотрю счета',
    get_letters: 'Смотрю переписку',
    get_history: 'Поднимаю историю',
    get_work: 'Смотрю работу',
    get_registry: 'Смотрю реестр',
    list_documents: 'Смотрю документы',
    read_file: 'Читаю файл',
    list_tkp: 'Смотрю ТКП',
    open_tkp: 'Открываю ТКП',
    list_forms: 'Ищу формы',
    analyze_form: 'Разбираю форму',
    list_dir: 'Смотрю рабочую папку',
    read_agent_file: 'Читаю файл',
    glob: 'Ищу файлы',
    grep: 'Ищу по текстам',
    describe_schema: 'Смотрю структуру базы',
    query_data: 'Делаю выборку из базы',
    ask_options: 'Спрашиваю уточнение',
    web_search: 'Ищу в интернете',
    expert_norms: 'Подбираю нормы',

    // склад
    search_products: 'Ищу в номенклатуре',
    search_market: 'Ищу на складе',
    get_product: 'Смотрю товар',
    get_stock: 'Смотрю остатки на складе',
    get_price_history: 'Смотрю историю закупок',
    get_procurement: 'Смотрю закупки',
    compare_prices: 'Сравниваю цены',
    get_warehouse: 'Смотрю склад',

    // люди
    get_employee: 'Смотрю сотрудника',
    get_employee_pay: 'Считаю начисления',

    // действия
    run_analysis: 'Разбираю документы',
    run_calc: 'Считаю смету',
    patch_position: 'Правлю позицию',
    patch_positions: 'Правлю позиции',
    add_position: 'Добавляю позицию',
    delete_position: 'Удаляю позицию',
    edit_finance: 'Правлю финансы',
    edit_estimate: 'Правлю просчёт',
    edit_plan: 'Правлю план',
    edit_mtr: 'Правлю материалы',
    remove_mtr: 'Убираю материал',
    answer_gap: 'Закрываю пробел',
    approve_all: 'Подтверждаю позиции',
    finalize_calc: 'Закрываю просчёт',
    apply_expert_norm: 'Применяю норму',
    reset_stage: 'Сбрасываю этап',
    cancel_analysis: 'Отменяю разбор',
    delete_session: 'Удаляю сессию',
    create_analysis_session: 'Начинаю разбор',
    save_to_card: 'Сохраняю в карточку',

    // документы
    make_excel: 'Собираю таблицу',
    make_report: 'Собираю отчёт',
    make_report_any: 'Собираю отчёт',
    make_tkp: 'Готовлю ТКП',
    edit_tkp: 'Правлю ТКП',
    send_tkp: 'Отправляю ТКП',
    make_obs_letter: 'Готовлю письмо',
    send_letter: 'Отправляю письмо',
    request_docs: 'Запрашиваю документы',
    fill_form: 'Заполняю форму',
    attach_filled_form: 'Прикладываю форму',
    attach_to_card: 'Прикладываю к карточке',
    refine_file: 'Дополняю файл',
    enrich_customer: 'Дополняю контрагента',

    // файлы агента
    write_agent_file: 'Создаю файл',
    edit_agent_file: 'Правлю файл',
    delete_agent_file: 'Удаляю файл',
    move_agent_file: 'Перемещаю файл',
    attach_agent_file: 'Прикладываю файл',

    // картинки
    generate_image: 'Рисую картинку',

    // ── Найдено тестом 01.12.2026: 9 инструментов без русского названия ────
    // Пока их не было в словаре, в ленте рядом с нормальными строками
    // появлялось «Работаю» без объекта — РП не понимал, что происходит.
    find_in_document: 'Ищу по тексту документа',
    // Каталог файлов беседы (15.12.2026): поиск по всем файлам чата сразу.
    search_files: 'Ищу по всем файлам чата',
    // Harness CRM: действия теми же роутами, что кнопки в интерфейсе.
    crm_discover: 'Смотрю, какие действия доступны',
    crm_call: 'Выполняю действие в CRM',
    crm_manifest_check: 'Проверяю каталог действий',
    close_analysis: 'Закрываю анализ',
    read_contract: 'Смотрю контракт действия',
    // Общая папка офиса (17.12.2026): листинг/поиск, запись и правка файлов.
    list_shared_drive: 'Смотрю общую папку офиса',
    write_shared_file: 'Записываю файл в общую папку',
    edit_shared_file: 'Правлю файл в общей папке',
    // Глубокий анализ L1/L2/L3 (18.12.2026)
    research_plan: 'Составляю план анализа',
    research_note: 'Пишу заметку анализа',
    research_status: 'Проверяю чек-лист анализа',
    research_finish: 'Закрываю анализ',
    load_skill: 'Подключаю скил',
    calc_check: 'Проверяю расчёт',
    // D-580 (WP3/WP7/WP8/WP10)
    search_employees: 'Ищу сотрудника',
    get_employee: 'Смотрю карточку сотрудника',
    get_user_activity: 'Проверяю активность пользователя',
    remember: 'Запоминаю',
    recall_memory: 'Вспоминаю',
    forget: 'Забываю',
    web_search_multi: 'Ищу в интернете',
    web_fetch: 'Читаю страницу',
    start_research: 'Запускаю глубокий ресёрч',
    research_job_status: 'Смотрю статус ресёрча',
    cancel_research: 'Останавливаю ресёрч',
    spawn_agent: 'Запускаю агента-помощника',
    wait_agent: 'Жду результата агента',
    send_to_agent: 'Уточняю у агента',
    list_agents: 'Смотрю список агентов',
    get_tkp: 'Смотрю ТКП',
    preview_tkp: 'Готовлю предпросмотр ТКП',
    get_acts: 'Смотрю акты',
    get_customer: 'Смотрю заказчика',
    get_timesheet: 'Смотрю табель',
    get_employee_earnings: 'Считаю заработок',
    get_fot: 'Считаю фонд оплаты труда',
    get_correspondence: 'Смотрю переписку',

    // ── Пакет G–J (what-if / xlsx-diff / допуска / склад WRITE) ───────────
    preview_calc: 'Считаю вариант без записи',
    diff_customer_xlsx: 'Сверяю ведомость с файлом заказчика',
    get_permits: 'Смотрю допуска',
    check_crew_ready: 'Проверяю готовность бригады',
    get_call_summary: 'Смотрю сводку звонков',
    reserve_stock: 'Резервирую МТР на складе',
    issue_stock: 'Выдаю МТР со склада',
    verify_card_write: 'Проверяю, что легло в карточку',
    edit_crew: 'Правлю бригаду',
    edit_visits: 'Правлю заезды',
    set_checklist_answer: 'Отвечаю в чек-листе',
    clear_checklist_answer: 'Снимаю ответ из чек-листа',
    undo_last: 'Откатываю последнюю запись',
    card_fields: 'Смотрю поля карточки',
    send_file: 'Прикладываю файл',
    list_files: 'Смотрю файлы',
    get_call: 'Слушаю звонок',
    get_chat: 'Читаю переписку',
    get_email: 'Читаю письмо',
    get_payments: 'Смотрю платежи',
    get_cash: 'Смотрю кассу',
    get_approvals: 'Смотрю согласования',
    show_preview: 'Показываю на экране',

    // ── Найдено гейтом 12.12.2026: три инструмента без названия ──────────
    // В ленте рядом с нормальными строками появлялось «Работаю».
    delete_positions: 'Удаляю позиции',
    set_positions: 'Перезаписываю ведомость',
    export_query_xlsx: 'Выгружаю Excel из запроса'
  };

  /**
   * Название инструмента по-русски.
   * Неизвестный — «Работаю» (без технического имени в ленте).
   */
  function actionOf(tool) {
    var t = String(tool || '').trim();
    return ACTIONS[t] || 'Работаю';
  }

  /**
   * Строка действия в формате Cursor: что сделал и сколько.
   * @param {string} tool
   * @param {object} info — { chars, pages, count, status }
   * @returns {string}
   */
  function actionLine(tool, info) {
    var i = info || {};
    var base = actionOf(tool);
    var t = String(tool || '');
    // Страницы и символы — там, где они информативны.
    if (t === 'read_file' && Number(i.pages) > 0) {
      return base + ': ' + i.pages + ' стр.';
    }
    if (i.chars != null && Number(i.chars) > 0) {
      var kb = Math.round(Number(i.chars) / 1000);
      return base + (kb >= 1 ? ' · ' + kb + ' тыс. симв.' : ' · ' + i.chars + ' симв.');
    }
    if (Number(i.count) > 0) return base + ': ' + i.count;
    return base;
  }

  /** Действие завершено — прошедшее время для строки после выполнения. */
  function doneLine(tool, info) {
    var line = actionLine(tool, info);
    // Настоящее → прошедшее: «Читаю файл» → «Прочитал файл».
    return line
      .replace(/^Читаю/, 'Прочитал')
      .replace(/^Смотрю/, 'Посмотрел')
      .replace(/^Ищу/, 'Нашёл')
      .replace(/^Собираю/, 'Собрал')
      .replace(/^Считаю/, 'Посчитал')
      .replace(/^Готовлю/, 'Подготовил')
      .replace(/^Отправляю/, 'Отправил')
      .replace(/^Правлю/, 'Поправил')
      .replace(/^Удаляю/, 'Удалил')
      .replace(/^Добавляю/, 'Добавил')
      .replace(/^Прикладываю/, 'Приложил')
      .replace(/^Создаю/, 'Создал')
      .replace(/^Заполняю/, 'Заполнил')
      .replace(/^Начинаю/, 'Начал')
      .replace(/^Разбираю/, 'Разобрал')
      .replace(/^Подбираю/, 'Подобрал')
      .replace(/^Сравниваю/, 'Сравнил')
      .replace(/^Делаю/, 'Сделал')
      .replace(/^Рисую/, 'Нарисовал')
      .replace(/^Спрашиваю/, 'Спросил')
      .replace(/^Перемещаю/, 'Переместил')
      .replace(/^Дополняю/, 'Дополнил')
      .replace(/^Применяю/, 'Применил')
      .replace(/^Закрываю/, 'Закрыл')
      .replace(/^Подтверждаю/, 'Подтвердил')
      .replace(/^Сбрасываю/, 'Сбросил')
      .replace(/^Отменяю/, 'Отменил')
      .replace(/^Запрашиваю/, 'Запросил')
      .replace(/^Открываю/, 'Открыл')
      .replace(/^Поднимаю/, 'Поднял')
      .replace(/^Проверяю/, 'Проверил')
      .replace(/^Сверяю/, 'Сверил')
      .replace(/^Резервирую/, 'Зарезервировал')
      .replace(/^Выдаю/, 'Выдал')
      .replace(/^Откатываю/, 'Откатил')
      .replace(/^Снимаю/, 'Снял')
      .replace(/^Отвечаю/, 'Ответил')
      .replace(/^Смотрю/, 'Посмотрел')
      .replace(/^Прикладываю/, 'Приложил')
      .replace(/^Слушаю/, 'Прослушал')
      .replace(/^Читаю/, 'Прочитал');
  }

  var api = {
    ACTIONS: ACTIONS,
    actionOf: actionOf,
    actionLine: actionLine,
    doneLine: doneLine
  };

  if (typeof window !== 'undefined') window.AsgardMimirStream = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();

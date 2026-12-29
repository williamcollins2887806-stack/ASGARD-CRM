'use strict';
/**
 * mimir-confirm-titles.js — человеческие заголовки карточек подтверждения
 * Мимира (D-580, WP2-2.8).
 *
 * Раньше 11 write-инструментов показывали РП «Выполнить: delete_positions»
 * (имя функции вместо действия). Карта вынесена в отдельный модуль, чтобы
 * её проверял тест-страж по ВСЕМУ WRITE_TOOLS: у каждого должна быть
 * осмысленная подпись, а не «Выполнить: <name>».
 */

const TITLES = {
  make_tkp: 'Создать ТКП',
  edit_tkp: 'Изменить ТКП',
  send_tkp: 'Отправить ТКП клиенту',
  send_letter: 'Отправить письмо',
  run_analysis: 'Запустить анализ',
  patch_position: 'Изменить позицию',
  run_calc: 'Собрать смету',
  edit_finance: 'Изменить финансы',
  make_excel: 'Создать Excel',
  make_report: 'Сделать отчёт',
  attach_to_card: 'Загрузить в карточку',
  fill_form: 'Заполнить форму',
  attach_filled_form: 'Приложить форму',
  preview_tkp: 'Предпросмотр ТКП',
  patch_positions: 'Изменить несколько позиций',
  add_position: 'Добавить позицию',
  delete_position: 'Удалить позицию',
  answer_gap: 'Ответить на пробел в данных',
  edit_plan: 'Изменить план работ',
  edit_mtr: 'Изменить материал или технику',
  remove_mtr: 'Убрать материал из перечня',
  expert_norms: 'Подобрать нормы',
  apply_expert_norm: 'Применить норму к позиции',
  finalize_calc: 'Закрыть просчёт',
  edit_estimate: 'Изменить смету',
  save_to_card: 'Сохранить в карточку',
  approve_all: 'Согласовать все позиции',
  request_docs: 'Запросить документы у заказчика',
  cancel_analysis: 'Отменить анализ',
  reset_stage: 'Сбросить этап разбора',
  delete_session: 'Удалить сессию просчёта',
  refine_file: 'Дописать техническое задание',
  write_agent_file: 'Создать файл',
  edit_agent_file: 'Изменить файл',
  delete_agent_file: 'Удалить файл',
  move_agent_file: 'Переместить файл',
  attach_agent_file: 'Приложить файл к карточке',
  make_report_any: 'Сделать отчёт',
  export_query_xlsx: 'Выгрузить Excel из запроса',
  make_obs_letter: 'Сделать письмо ОБС',
  enrich_customer: 'Дополнить данные заказчика',
  write_shared_file: 'Записать файл в общую папку',
  edit_shared_file: 'Изменить файл в общей папке',
  // ── D-580 (WP2-2.8): 11 подписей, которых не было ─────────────────────
  delete_positions: 'Удалить несколько позиций',
  set_positions: 'Записать ведомость объёмов',
  edit_crew: 'Изменить состав бригады',
  edit_visits: 'Изменить график выездов',
  set_checklist_answer: 'Ответить на пункт чек-листа',
  clear_checklist_answer: 'Очистить ответ чек-листа',
  undo_last: 'Отменить последнюю правку',
  reserve_stock: 'Зарезервировать товар на складе',
  issue_stock: 'Списать товар со склада',
  crm_call: 'Выполнить действие в CRM',
  close_analysis: 'Закрыть анализ',
};

/**
 * @param {string} name — имя write-инструмента
 * @returns {string} человеческая подпись; если её нет — «Выполнить: <name>»
 */
function confirmTitle(name) {
  return TITLES[name] || ('Выполнить: ' + String(name || 'инструмент'));
}

function hasTitle(name) {
  return Object.prototype.hasOwnProperty.call(TITLES, name);
}

module.exports = { TITLES, confirmTitle, hasTitle };

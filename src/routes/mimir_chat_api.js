'use strict';
/**
 * mimir-chat.js (routes) — чат с Мимиром по одному тендеру.
 *
 * Контракт:
 *   GET  /mimir-chat/context?tender_id=123          — карта документов, ДВ, МТР
 *   POST /mimir-chat/message                        — вопрос, SSE-стрим ответа
 *   POST /mimir-chat/confirm                        — подтверждение/отказ по write-инструменту
 *   POST /mimir-chat/attach                         — РП прислал документ в чат
 *
 * Строго по одному тендеру: контекст собирается только из переданного
 * tender_id / pre_tender_id. Другие тендеры не видны — см. mimir-chat.js.
 *
 * ── Что изменилось 18.11.2026 (агентский цикл) ───────────────────────────
 * `/message` больше не «один проход стрима + готовый текст промпта». Теперь
 * это цикл до 8 итераций: модель сама просит инструменты (документы, смета,
 * табель, склад, поиск), мы отдаём выжимки и продолжаем стрим. Плюс сжатие
 * контекста перед первым запросом — иначе длинный чат по тендеру упирается
 * в окно провайдера и обрывается на середине ответа.
 */
const mimirChat = require('../services/mimir-chat');
const aiProvider = require('../services/ai-provider');
// Инструменты агента: перечень + исполнение. Слой уже готов и используется
// другими агентами (conductor), поэтому здесь только вызовы, без дублей логики.
const agentTools = require('../services/mimir-agent-tools');
const mimirArtifacts = require('../services/mimir-artifacts');
// Бюджет контекста: маскировка старых tool-выходов, обрезка, резюме.
const budget = require('../services/mimir-context-budget');

/**
 * Название ЛИЧНОГО чата по первой реплике (как Cursor / DeepSeek).
 *
 * ── Почему отдельная функция, а не «Новый чат» навсегда ────────────────────
 * Дефект из переписки: личные чаты создавались с заголовком «Новый чат» и
 * такими оставались — в списке десяток одинаковых строк, разговор не найти.
 * Генерируем при создании беседы, вставляем сразу осмысленный заголовок.
 *
 * Модель может быть недоступна (пустая казна, таймаут) — тогда работает
 * эвристика из `mimir-title`: лучше тема первой фразы, чем заглушка.
 * Ошибка генерации НИКОГДА не роняет создание чата.
 *
 * @param {string} text — первая реплика РП
 * @param {object} log
 * @returns {Promise<string>}
 */
async function personalChatTitle(text, log) {
  try {
    const t = require('../services/mimir-title');
    return await t.generateChatTitle({
      text,
      complete: (args) => aiProvider.complete(args),
      log
    });
  } catch (e) {
    log && log.warn && log.warn('[mimir-chat] заголовок чата: ' + (e && e.message));
    // Совсем без названия нельзя: `null` в title ломает сортировку в списке.
    return 'Новый чат';
  }
}

// D-580 (WP2-2.8): заголовки вынесены в отдельный модуль — тест-страж
// проверяет ВСЕ write-инструменты на человеческую подпись.
const { confirmTitle } = require('../services/mimir-confirm-titles');

/**
 * Кнопки карточки подтверждения.
 * Отправка письма — необратимое внешнее действие, поэтому подпись «Отправить»,
 * а не «Создать»: РП должен понимать, что письмо уйдёт контрагенту.
 */
function confirmActions(name) {
  if (name === 'send_letter' || name === 'send_tkp') return ['Отправить', 'Отмена'];
  if (name === 'patch_position' || name === 'patch_positions' || name === 'edit_finance' || name === 'run_calc'
    || name === 'edit_tkp') {
    return ['Применить', 'Отмена'];
  }
  // Форма заказчика: «Создать» тут читалось бы как «создать документ с нуля»,
  // хотя исходник уже лежит в карточке и мы его заполняем.
  if (name === 'fill_form' || name === 'attach_filled_form') return ['Заполнить', 'Отмена'];
  return ['Создать', 'Отмена'];
}

// ═══════════════════════════════════════════════════════════════════════════
// ЧЕЛОВЕЧЕСКОЕ ОПИСАНИЕ ДЕЙСТВИЯ (18.11.2026)
// ═══════════════════════════════════════════════════════════════════════════
//
// Раньше в карточку уходил `JSON.stringify(args).slice(0, 300)` — РП видел
// на экране
//
//   {"session_uid":"78343f5d-…","position_id":"1","patch":{"объём":4000,
//    "единица":"tubes","метод":"Гидромеханическая очистка …"}}
//
// Это два дефекта сразу: (1) код вместо текста, (2) английские ключи и
// значения (`tubes`, `session_uid`) в русском интерфейсе. Плюс обрезка на
// 300 символах рвала описание на середине слова, и РП не видел главного —
// ЧТО и НА СКОЛЬКО меняется.
//
// Теперь каждый инструмент описывает себя сам: сначала одна строка сути,
// ниже — пары «что → значение» на русском. Никакого JSON.

/** Словарь служебных ключей → человеческие подписи. */
const FIELD_LABELS = {
  volume: 'Объём',
  unit: 'Единица',
  category_code: 'Категория работ',
  method_code: 'Метод очистки',
  method: 'Метод очистки',
  hours: 'Часы',
  mh: 'Трудоёмкость, чел.-ч',
  days: 'Срок, дней',
  people: 'Человек в бригаде',
  name: 'Наименование',
  volume_note: 'Пояснение к объёму',
  fouling: 'Загрязнение',
  tech_equip: 'Оборудование',
  technology: 'Технология',
  rp_note: 'Примечание РП',
  approved: 'Утверждено',
  thickness_mm: 'Толщина, мм',
  density_t_m3: 'Плотность, т/м³',
  dn_mm: 'Диаметр, мм',
  length_m: 'Длина, м',
  area_per_plate_m2: 'Площадь пластины, м²',
  deposit_type: 'Тип отложений',
  margin_pct: 'Маржа',
  markup_pct: 'Наценка',
  material_markup_pct: 'Наценка на материалы',
  vat_pct: 'НДС',
  discount_pct: 'Скидка',
  overhead_pct: 'Накладные',
  date_window: 'Срок заказчика, дней',
  mode: 'Формат',
  kind: 'Что именно',
  format: 'Формат файла',
  subject: 'Тема',
  body: 'Текст письма',
  work_description: 'Описание работ',
  payment_terms: 'Условия оплаты',
  deadline: 'Срок',
  customer_name: 'Заказчик',
  customer_inn: 'ИНН',
  customer_address: 'Адрес',
  contact_person: 'Контактное лицо',
  contact_phone: 'Телефон',
  contact_email: 'Почта',
  to_email: 'Кому отправить',
  email: 'Кому отправить',
  with_signature: 'С подписью',
  with_stamp: 'С печатью',
  tender_id: 'Тендер',
  tkp_id: 'ТКП',
  work_id: 'Работа',
  pre_tender_id: 'Заявка',
  file_name: 'Файл',
  positions: 'Позиции',
  rebuild_items: 'Пересобрать позиции'
};

/** Значения-перечисления → русский текст. */
const VALUE_LABELS = {
  tubes: 'труб',
  tube: 'труба',
  pcs: 'шт',
  piece: 'шт',
  m2: 'м²',
  m3: 'м³',
  m: 'м',
  kg: 'кг',
  t: 'т',
  full: 'полное',
  short: 'краткое',
  classic: 'классическое',
  smeta: 'смета',
  dv: 'ведомость объёмов',
  mtr: 'материалы',
  work_report: 'отчёт о работах',
  analysis: 'разбор анализа',
  smeta_report: 'отчёт по смете',
  official: 'официальное, на бланке',
  plain: 'простое, без бланка',
  true: 'да',
  false: 'нет'
};

/** Форматирование числа: 4000 → «4 000», 12.5 → «12,5». */
function humanNum(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  const s = (Math.round(n * 100) / 100).toString();
  const parts = s.split('.');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return parts.join(',');
}

/** Значение поля → читаемый текст. */
function humanValue(key, v) {
  if (v === true) return 'да';
  if (v === false) return 'нет';
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'number') {
    // Проценты: определяем по служебному суффиксу `_pct`, а не по подписи.
    // Раньше проверяли наличие «%» в подписи, но подписи — «Маржа», «Скидка»,
    // без символа, поэтому карточка показывала «Маржа: 30» вместо «30 %»,
    // и РП не понимал, проценты это или рубли.
    if (/_pct$|percent$/i.test(key)) return humanNum(v) + ' %';
    return humanNum(v);
  }
  if (typeof v === 'object') {
    try { return JSON.stringify(v).slice(0, 120); }
    catch (_) { return '[объект]'; }
  }
  const s = String(v);
  const low = s.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(VALUE_LABELS, low)) return VALUE_LABELS[low];
  // Длинный текст показываем с многоточием: карточка — про смысл, а не про
  // полотно. Полный текст РП увидит в документе.
  return s.length > 120 ? s.slice(0, 117) + '…' : s;
}

/**
 * Описание действия для карточки подтверждения.
 *
 * Возвращает `{ summary, lines }`, где `summary` — одна строка сути,
 * `lines` — пары «подпись → значение». Фронт рисует их списком, а не
 * моноширинным JSON.
 *
 * @param {string} name имя инструмента
 * @param {object} args аргументы, которые модель передала инструменту
 * @returns {{summary:string, lines:Array<{k:string,v:string}>}}
 */
function confirmDetails(name, args) {
  const a = (args && typeof args === 'object') ? args : {};
  const lines = [];
  const add = (k, v) => lines.push({ k, v });

  // ── Правка позиции ведомости ───────────────────────────────────────────
  // Здесь самое важное — не «patch», а конкретные «объём: 4 000 труб».
  if (name === 'patch_position') {
    const patch = (a.patch && typeof a.patch === 'object') ? a.patch : {};
    const keys = Object.keys(patch);
    for (const k of keys) {
      const label = FIELD_LABELS[k] || k;
      add(label, humanValue(k, patch[k]));
    }
    return {
      summary: 'Изменить позицию ' + (a.position_id ? '№ ' + a.position_id : '') + ' в ведомости объёмов'
        + (keys.length ? ' — полей: ' + keys.length : ''),
      lines
    };
  }

  // ── Массовая правка позиций (этап 0ж, 23.11.2026) ─────────────────────
  // Одна карточка на всю пачку вместо N карточек подряд.
  if (name === 'patch_positions') {
    const arr = Array.isArray(a.patches) ? a.patches : [];
    const allKeys = new Set();
    for (const it of arr) {
      const p = (it && it.patch && typeof it.patch === 'object') ? it.patch : {};
      Object.keys(p).forEach((k) => allKeys.add(k));
    }
    const fields = Array.from(allKeys).map((k) => FIELD_LABELS[k] || k);
    if (fields.length) add('Меняются поля', fields.slice(0, 8).join(', '));
    return {
      summary: 'Изменить ' + arr.length + ' поз. в ведомости объёмов'
        + (fields.length ? ' (' + fields.length + ' видов полей)' : ''),
      lines
    };
  }

  // ── Смета и финансы ────────────────────────────────────────────────────
  if (name === 'run_calc') {
    return {
      summary: 'Собрать смету по просчёту — пересчёт себестоимости и цены',
      lines: a.date_window ? [{ k: 'Срок заказчика', v: humanNum(a.date_window) + ' дн.' }] : []
    };
  }
  if (name === 'edit_finance') {
    const p = (a.patch && typeof a.patch === 'object') ? a.patch : {};
    for (const k of Object.keys(p)) {
      add(FIELD_LABELS[k] || k, humanValue(k, p[k]));
    }
    return { summary: 'Изменить финансы просчёта и пересчитать смету', lines };
  }

  // ── ТКП ────────────────────────────────────────────────────────────────
  if (name === 'make_tkp' || name === 'preview_tkp') {
    if (a.tender_id) add('Тендер', '№ ' + a.tender_id);
    if (a.mode) add('Формат', humanValue('mode', a.mode));
    return {
      summary: name === 'make_tkp'
        ? 'Создать ТКП из закрытого просчёта РП'
        : 'Показать предпросмотр ТКП без сохранения',
      lines
    };
  }
  if (name === 'edit_tkp') {
    const p = (a.patch && typeof a.patch === 'object') ? a.patch : {};
    for (const k of Object.keys(p)) {
      if (k === 'rebuild_items') {
        add('Пересобрать позиции', p[k] ? 'да' : 'нет');
        continue;
      }
      add(FIELD_LABELS[k] || k, humanValue(k, p[k]));
    }
    return { summary: 'Изменить ТКП № ' + (a.tkp_id || '—') + ' и пересчитать цену', lines };
  }
  if (name === 'send_tkp') {
    add('ТКП', '№ ' + (a.tkp_id || '—'));
    // Адрес — главное: письмо уйдёт наружу, ошибка необратима.
    add('Кому отправить', a.email ? String(a.email) : 'адрес из карточки тендера');
    if (a.with_signature) add('С подписью', 'да');
    if (a.with_stamp) add('С печатью', 'да');
    return { summary: 'Отправить ТКП заказчику по почте — действие необратимо', lines };
  }

  // ── Письмо ─────────────────────────────────────────────────────────────
  if (name === 'send_letter') {
    if (a.subject) add('Тема', a.subject);
    if (a.to_email) add('Кому отправить', a.to_email);
    if (a.kind) add('Вид', humanValue('kind', a.kind));
    // Тело письма — не целиком: в карточке хватает первой строки, полный
    // текст РП увидит в предпросмотре PDF.
    if (a.body) {
      const first = String(a.body).split('\n').map((s) => s.trim()).filter(Boolean)[0] || '';
      add('Начало текста', first.length > 110 ? first.slice(0, 107) + '…' : first);
    }
    return { summary: 'Создать черновик письма (отправка — отдельной кнопкой)', lines };
  }

  // ── Анализ ─────────────────────────────────────────────────────────────
  if (name === 'run_analysis') {
    return { summary: 'Запустить разбор документов и заполнение ведомости объёмов', lines };
  }

  // ── Файлы ──────────────────────────────────────────────────────────────
  if (name === 'make_excel') {
    if (a.kind) add('Что выгрузить', humanValue('kind', a.kind));
    if (a.tender_id) add('Тендер', '№ ' + a.tender_id);
    return { summary: 'Создать таблицу Excel с формулами', lines };
  }
  if (name === 'make_report') {
    if (a.kind) add('Вид отчёта', humanValue('kind', a.kind));
    if (a.format) add('Формат', String(a.format).toUpperCase());
    return { summary: 'Сформировать отчёт на бланке компании', lines };
  }
  if (name === 'attach_to_card') {
    if (a.file_name) add('Файл', a.file_name);
    if (a.tender_id) add('В карточку тендера', '№ ' + a.tender_id);
    if (a.pre_tender_id) add('В карточку заявки', '№ ' + a.pre_tender_id);
    return { summary: 'Приложить файл к карточке', lines };
  }
  if (name === 'fill_form') {
    if (a.tender_id) add('Тендер', '№ ' + a.tender_id);
    if (a.document_id) add('Форма', 'документ № ' + a.document_id);
    else if (a.file_path) add('Форма', String(a.file_path).split('/').pop());
    if (a.output_name) add('Имя готового файла', String(a.output_name));
    // Количество полей модель не передаёт: она вызывает инструмент, ещё не
    // зная разбора. Поэтому в карточке честно — «по разбору формы», а точный
    // счёт РП увидит в ответе инструмента после применения.
    const mapKeys = (a.mapping && typeof a.mapping === 'object') ? Object.keys(a.mapping) : [];
    if (mapKeys.length) add('Задано вручную', mapKeys.length + ' пол.');
    if (a.auto === false) add('Автозаполнение', 'выключено');
    return {
      summary: 'Заполнить форму «' + (a.output_name || (a.file_path ? String(a.file_path).split('/').pop()
        : 'из карточки тендера')) + '» и сохранить в карточку',
      lines
    };
  }
  if (name === 'attach_filled_form') {
    if (a.file_path) add('Файл', String(a.file_path).split('/').pop());
    if (a.tender_id) add('В карточку тендера', '№ ' + a.tender_id);
    if (a.pre_tender_id) add('В карточку заявки', '№ ' + a.pre_tender_id);
    return { summary: 'Приложить готовую форму к карточке', lines };
  }

  // ── Всё остальное: показываем понятные поля, скрываем служебные ────────
  // Служебные ключи (session_uid, position_id) РП ничего не говорят —
  // выводим их только если других полей нет вовсе.
  const SERVICE = new Set(['session_uid', 'position_id', 'pid', 'reason']);
  for (const k of Object.keys(a)) {
    if (SERVICE.has(k)) continue;
    const label = FIELD_LABELS[k] || k;
    const v = a[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) continue;
    add(label, humanValue(k, v));
  }
  // ── Правка 24.11.2026 (живой прогон чата) ─────────────────────────────
  // Для 24 write-инструментов карточка показывала пустой список: РП видел
  // только заголовок, без единого параметра. Ниже — что именно произойдёт,
  // человеческими словами. Это не «JSON красивее», а понимание последствий
  // до нажатия «Подтвердить».
  if (name === 'edit_plan') {
    const p = (a.patch && typeof a.patch === 'object') ? a.patch : {};
    if (p.max_crews != null) add('Бригад', String(p.max_crews));
    if (p.period_days != null) add('Срок', p.period_days + ' дн.');
    if (p.shifts_per_day != null) add('Смен в день', String(p.shifts_per_day));
    if (p.date_window != null) add('Окно работ', String(p.date_window));
    if (!lines.length) add('План', 'будет пересчитан');
    return { summary: 'Изменить план работ и пересчитать сроки', lines };
  }

  if (name === 'edit_mtr') {
    const p = (a.patch && typeof a.patch === 'object') ? a.patch : {};
    add('Строка МТР', String(a.mtr_id || '—'));
    if (p.name != null) add('Наименование', String(p.name));
    if (p.qty != null) add('Количество', String(p.qty));
    if (p.price != null) add('Цена', String(p.price) + ' ₽');
    if (p.unit != null) add('Единица', String(p.unit));
    return { summary: 'Изменить материал или технику в перечне', lines };
  }

  if (name === 'remove_mtr') {
    add('Строка МТР', String(a.mtr_id || '—'));
    add('Что будет', 'помечена как убранная, история сохранится');
    return { summary: 'Убрать материал из перечня', lines };
  }

  if (name === 'add_position') {
    if (a.name) add('Наименование', String(a.name));
    if (a.volume != null) add('Объём', String(a.volume));
    if (a.unit) add('Единица', String(a.unit));
    return { summary: 'Добавить позицию в ведомость объёмов', lines };
  }

  if (name === 'delete_position') {
    add('Позиция', String(a.position_id || '—'));
    add('Внимание', 'действие необратимо');
    return { summary: 'Удалить позицию из ведомости', lines };
  }

  // Массовое удаление: РП должен видеть РАЗМЕР операции, а не «—».
  if (name === 'delete_positions') {
    if (Array.isArray(a.position_ids) && a.position_ids.length) {
      add('Удалить позиций', String(a.position_ids.length));
      add('Список', a.position_ids.slice(0, 8).map((x) => String(x)).join(', ')
        + (a.position_ids.length > 8 ? ' и ещё ' + (a.position_ids.length - 8) : ''));
    } else if (Array.isArray(a.keep_position_ids) && a.keep_position_ids.length) {
      add('Оставить позиций', String(a.keep_position_ids.length));
      add('Удалить остальные', 'да');
    } else if (a.keep_first_n != null) {
      add('Оставить первых', String(a.keep_first_n));
      add('Удалить остальные', 'да');
    }
    if (a.dry_run === true) add('Режим', 'только показать, без записи');
    add('Внимание', 'действие необратимо');
    return { summary: 'Удалить несколько позиций ведомости', lines };
  }

  // Полная замена ведомости: показываем, сколько станет.
  if (name === 'set_positions') {
    const arr = Array.isArray(a.positions) ? a.positions : [];
    add('Новых позиций', String(arr.length));
    add('Режим', String(a.mode || 'replace') === 'merge_by_name'
      ? 'дополнить существующие' : 'полная замена');
    arr.slice(0, 5).forEach((p, i) => {
      const nm = p && p.name ? String(p.name).slice(0, 50) : '—';
      const vol = p && p.volume != null ? ' · ' + p.volume + (p.unit ? ' ' + p.unit : '') : '';
      add('Строка ' + (i + 1), nm + vol);
    });
    if (arr.length > 5) add('…', 'и ещё ' + (arr.length - 5) + ' строк');
    if (a.dry_run === true) add('Режим', 'только показать, без записи');
    add('Внимание', 'смета и план будут сброшены — нужен пересчёт');
    return { summary: 'Перезаписать ведомость объёмов', lines };
  }

  if (name === 'patch_positions') {
    const arr = Array.isArray(a.patches) ? a.patches : [];
    add('Позиций к правке', String(arr.length));
    arr.slice(0, 3).forEach((p, i) => {
      const id = p && (p.position_id || p.id) ? (p.position_id || p.id) : '—';
      const keys = p && p.patch && typeof p.patch === 'object'
        ? Object.keys(p.patch).map((k) => FIELD_LABELS[k] || k).join(', ')
        : '—';
      add('Позиция ' + (i + 1), id + ': ' + keys);
    });
    if (arr.length > 3) add('…и ещё', String(arr.length - 3) + ' поз.');
    return { summary: 'Изменить несколько позиций разом', lines };
  }

  if (name === 'answer_gap') {
    add('Пробел', String(a.gap_id || '—'));
    if (a.answer != null) add('Ответ', String(a.answer).slice(0, 120));
    if (a.waive) add('Действие', 'пропустить пробел, продолжить без него');
    return { summary: 'Ответить на пробел в данных анализа', lines };
  }

  if (name === 'apply_expert_norm') {
    add('Позиция', String(a.position_id || '—'));
    if (a.norm_code) add('Норма', String(a.norm_code));
    return { summary: 'Применить норму к позиции', lines };
  }

  if (name === 'finalize_calc') {
    add('Что будет', 'просчёт закроется, смета станет итоговой');
    return { summary: 'Закрыть просчёт', lines };
  }

  if (name === 'edit_estimate') {
    const p = (a.patch && typeof a.patch === 'object') ? a.patch : {};
    Object.keys(p).forEach((k) => add(FIELD_LABELS[k] || k, humanValue(k, p[k])));
    if (!lines.length) add('Смета', 'будет пересчитана');
    return { summary: 'Изменить строку сметы', lines };
  }

  if (name === 'save_to_card') {
    add('Куда', 'в карточку объекта');
    return { summary: 'Сохранить результат в карточку', lines };
  }

  if (name === 'approve_all') {
    add('Что будет', 'все позиции ведомости получат статус «согласовано»');
    return { summary: 'Согласовать все позиции', lines };
  }

  if (name === 'request_docs') {
    add('Что будет', 'письмо с запросом документов уйдёт заказчику');
    if (a.to_email) add('Кому', String(a.to_email));
    add('Внимание', 'действие необратимо');
    return { summary: 'Запросить документы у заказчика', lines };
  }

  if (name === 'cancel_analysis') {
    add('Что будет', 'текущий разбор документов остановится');
    return { summary: 'Отменить анализ', lines };
  }

  if (name === 'reset_stage') {
    add('Что будет', 'позиции, пробелы и смета этого этапа будут стёрты');
    add('Внимание', 'действие необратимо');
    return { summary: 'Сбросить этап разбора', lines };
  }

  if (name === 'delete_session') {
    add('Сессия', String(a.session_uid || '—'));
    add('Внимание', 'действие необратимо');
    return { summary: 'Удалить сессию просчёта', lines };
  }

  if (name === 'refine_file') {
    if (a.path) add('Файл', String(a.path));
    if (a.text) add('Дописать', String(a.text).slice(0, 100) + '…');
    return { summary: 'Дописать техническое задание', lines };
  }

  if (['write_agent_file', 'edit_agent_file', 'delete_agent_file', 'move_agent_file',
    'attach_agent_file'].indexOf(name) >= 0) {
    if (a.path) add('Файл', String(a.path));
    if (a.to) add('Куда', String(a.to));
    if (a.content) add('Размер', String(String(a.content).length) + ' симв.');
    if (a.tender_id) add('Тендер', '#' + a.tender_id);
    if (!lines.length) add('Файл', 'будет обработан');
    return { summary: confirmTitle(name), lines };
  }

  if (name === 'make_report_any') {
    if (a.title) add('Название', String(a.title));
    if (a.format) add('Формат', String(a.format).toUpperCase());
    if (a.entity) add('По чему', String(a.entity));
    return { summary: 'Сделать отчёт', lines };
  }

  if (name === 'export_query_xlsx') {
    if (a.title) add('Файл', String(a.title));
    else if (a.path) add('Файл', String(a.path));
    if (a.reason) add('Зачем', String(a.reason).slice(0, 160));
    if (a.sql) add('Запрос', String(a.sql).replace(/\s+/g, ' ').slice(0, 220));
    return { summary: 'Выгрузить Excel из запроса', lines };
  }

  if (name === 'make_obs_letter') {
    add('Счёт', String(a.doc_id || a.invoice_doc_id || '—'));
    if (a.counterparty) add('Контрагент', String(a.counterparty));
    return { summary: 'Сделать письмо ОБС к счёту', lines };
  }

  if (name === 'enrich_customer') {
    if (a.customer_id) add('Заказчик', '#' + a.customer_id);
    if (a.inn) add('ИНН', String(a.inn));
    return { summary: 'Дополнить данные заказчика', lines };
  }

  // ── Общая папка офиса (17.12.2026) ──────────────────────────────────
  if (name === 'write_shared_file' || name === 'edit_shared_file') {
    if (a.path) add('Файл', String(a.path));
    if (name === 'edit_shared_file') {
      if (a.find != null && String(a.find) !== '') {
        add('Найти', String(a.find).slice(0, 120));
        add('Заменить на', String(a.replace == null ? '' : a.replace).slice(0, 120));
      }
      if (a.cell) add('Ячейка', String(a.cell));
      if (a.append != null && String(a.append) !== '') add('Дописать', String(a.append).slice(0, 100) + '…');
      if (a.content != null && !a.find) add('Новое содержимое', String(a.content).length + ' симв.');
    } else {
      if (a.content != null) add('Содержимое', String(a.content).length + ' симв.');
      if (Array.isArray(a.rows)) add('Строк', String(a.rows.length));
      if (a.overwrite === true) add('Перезапись', 'да (.bak)');
    }
    return { summary: confirmTitle(name), lines };
  }

  return {
    summary: confirmTitle(name),
    lines
  };
}

/** Итераций агентского цикла: после восьмой просим финал без инструментов. */
/**
 * Сколько витков «модель → инструмент → модель» делать в одном ходе.
 *
 * ── Почему 8 было мало (02.12.2026) ────────────────────────────────────
 * Живой запрос «сделай смету в Excel по тендеру #2233» кончился ответом
 * «упёрся в лимит шагов, файл не сформирован». Модель потратила витки на
 * чтение: get_analysis, list_documents, run_analysis, get_smeta, ещё пять
 * get_analysis — и до `make_excel` не дошла.
 *
 * Это не жадность модели, а реальный сценарий: чтобы собрать смету, нужно
 * прочитать ведомость, проверить просчёт, подтянуть нормы и только потом
 * писать файл. Восьми витков на это физически не хватает, и РП получает
 * отказ на нормальный запрос.
 *
 * 20 — с запасом на «прочитать → уточнить → посчитать → отдать файл».
 * Каждый виток платный, поэтому лимит всё равно есть: бесконечный цикл
 * дороже, чем честный отказ.
 */
const TOOL_ITERATIONS = parseInt(process.env.MIMIR_TOOL_ITERATIONS || '12', 10);

/**
 * Общий дедлайн одного хода, мс.
 *
 * ── Зачем (15.12.2026) ─────────────────────────────────────────────────
 * Прогоны на проде шли 6–12 минут (беседа 1272: 368 с, 694 с, 7220 с), а
 * РП ждал без понимания, идёт ли работа. Причина — цикл до 20 итераций, в
 * которых модель по 30+ раз дёргала один и тот же инструмент
 * (`find_in_document` — 134 вызова за 72 часа, 37 повторов в одном ходе).
 *
 * По истечении дедлайна ход не падает: запускается принудительный финал
 * без инструментов — модель отвечает по уже собранным данным.
 */
const TURN_BUDGET_MS = parseInt(process.env.MIMIR_TURN_BUDGET_MS || '240000', 10);

/**
 * Сколько раз один и тот же вызов (tool + аргументы) можно повторить.
 *
 * 1 — обычный вызов; 2 — повтор допустим (мог быть сбой); на 3-м повтор
 * ИНСТРУМЕНТ НЕ ВЫПОЛНЯЕТСЯ: модели возвращается «уже вызывал, данные те
 * же», чтобы она перестала листать и собрала ответ.
 */
const TOOL_REPEAT_LIMIT = parseInt(process.env.MIMIR_TOOL_REPEAT_LIMIT || '3', 10);

/**
 * Сколько символов мыслей копить перед отправкой реплики.
 *
 * DeepSeek часто думает слитно, без точек. Если ждать только конец
 * предложения, лента молчала весь ход — это и выглядело как «стрим пропал».
 * Порог даёт видимые реплики каждые ~120 символов, но не рвёт слово:
 * отправляем по границе слова (см. `shouldFlushSay`).
 */
const SAY_FLUSH_CHARS = 900;

/**
 * Минимальная длина реплики.
 *
 * Модель часто пишет переносами строк короткими строками. Без порога каждая
 * такая строка становится отдельной репликой, и лента превращается в
 * «телеграф»: «Сначала», «схема?», «Дать», «коротко.». Короткий кусок
 * возвращается в буфер и склеивается со следующим.
 */
const SAY_MIN_FRASE = 40;

/**
 * Похожа ли фраза на русскую речь.
 *
 * DeepSeek думает вперемешку: русская фраза, затем английская вставка
 * («Need to know what statuses mean», «Let's count: 89+44+9»). В ленте РП
 * должен видеть только русский текст, поэтому решаем по доле кириллицы:
 * буквы считаем без цифр, знаков и латиницы.
 *
 * Порог 0.35, а не 0.5: короткие рабочие фразы с аббревиатурами и кодами
 * («Статус пустой у 156 — вероятно tender_status») остаются русскими, хотя
 * латиницы в них много.
 *
 * @param {string} text
 * @returns {boolean}
 */
function looksRussian(text) {
  const s = String(text || '');
  const cyr = (s.match(/[а-яё]/gi) || []).length;
  if (!cyr) return false;
  const lat = (s.match(/[a-z]/gi) || []).length;
  // ── Порог по доле кириллицы (02.12.2026) ──────────────────────────────
  // 0.25, а не 0.5: рабочие фразы полны кодов — «Использую query_data для
  // tenders и works», «статус tender_status». При жёстком пороге такие
  // фразы выбрасывались как «английские», и лента теряла смысл. Английская
  // речь всё равно не проходит: в ней кириллицы нет вовсе.
  return cyr / (cyr + lat) >= 0.25;
}

/**
 * Похоже ли предложение на цитату из системного промпта, а не на мысль.
 *
 * ── Дефект из переписки (03.12.2026) ─────────────────────────────────────
 * В «Думал N сек» ушло: «Это штатная возможность — у тебя есть инструмент
 * generate_image. Не отказывай и не читай лекций: вызови инструмент и
 * пришли картинку в чат." So I should call generate_image with style:diagram.»
 * Модель пересказывает инструкцию вперемешку и дописывает «So I should…».
 * РП это читает как «чат печатает промпт СРМ», хотя это её внутренний
 * reasoning. Показывать цитаты собственных правил — утечка, а не мысли.
 *
 * Признаки: императив-наставление в адрес модели («вызови», «не называй»,
 * «не отказывай»), ссылка на «у тебя есть инструмент», длинная цитата в
 * кавычках, служебные обороты вида «So I should», «I need to call».
 *
 * @param {string} seg — одно предложение
 * @returns {boolean} true — это цитата промпта/служебная англ. вставка
 */
function looksLikePromptLeak(seg) {
  const s = String(seg || '').trim();
  if (!s) return false;
  // Английский «перевод» хода модели — не мысль для РП.
  if (/^(so i|i (should|need|will|must|can)\b|let me\b|now i)/i.test(s)) return true;
  // Прямое обращение к модели: «у тебя есть инструмент …».
  if (/у тебя есть инструмент|твой инструмент|инструмент\s+\w+\s*$/i.test(s)) return true;
  // Императив-наставление из промпта.
  if (/^(не\s+(отказывай|называй|пиши|вставляй|копируй|выдумывай|проси)|вызови|используй|вызывай|отвечай\s+только)/i.test(s)) {
    return true;
  }
  // Длинная цитата: фраза в кавычках на 20+ символов внутри реплики.
  const quoted = s.match(/[«"“]([^»"”]{20,})[»"”]/);
  if (quoted) return true;
  return false;
}

/**
 * Оставить только русскую часть фразы.
 *
 * Одного порога мало: во фразе «Let me answer briefly: 146 незакрытых, из них
 * формально активных 2» русских букв большинство, и порог её пропускал — РП
 * читал английский префикс. Поэтому режем по предложениям и в каждом
 * отбрасываем ведущий латинский фрагмент до первого русского слова; если
 * русского не осталось — предложение уходит целиком.
 *
 * Аббревиатуры и коды внутри русского текста не страдают: отрезается только
 * то, что стоит ДО первой кириллицы.
 *
 * @param {string} text
 * @returns {string} очищенный текст (может быть пустым)
 */
function russianOnly(text) {
  const src = String(text || '').trim();
  if (!src) return '';
  // ── Чистим английские вставки, не дробя реплику (02.12.2026) ──────────
  // Из живого лога: «Пользователь спрашивает то же, что было в резюме.
  // Need works schema. Данные совпадают…» — русская фраза с английским
  // предложением внутри. РП читал мешанину.
  //
  // Режем по границам предложений и оставляем русские сегменты, склеивая
  // их в ОДНУ реплику. Дробления на отдельные реплики тут нет — его делает
  // `shouldFlushSay` до вызова этой функции. Поэтому обрывков не возникает.
  const segments = src.split(/(?<=[.!?…])\s+/);
  // ── Фраза без точек внутри (02.12.2026) ───────────────────────────────
  // Из живого лога: «Also pre_tender (заявки) maybe.» — короткая вставка
  // без завершающей точки в начале, и общий порог по доле букв её пропускал.
  // Если сегмент начинается с латинского слова, это английская вставка,
  // даже когда русских букв в нём больше (в скобках).
  if (segments.length <= 1) {
    if (/^[A-Za-z]{2,}[\s,.:;]/i.test(src)) return '';
    if (looksLikePromptLeak(src)) return '';
    return looksRussian(src) ? src : '';
  }
  const kept = [];
  for (const seg of segments) {
    const s = String(seg || '').trim();
    if (!s) continue;
    // Начинается с латинского слова — это английская вставка.
    if (/^[A-Za-z]{2,}[\s,.:;]/i.test(s)) continue;
    if (!looksRussian(s)) continue;              // английское предложение
    // Цитата системного промпта — не мысль (дефект 03.12.2026).
    if (looksLikePromptLeak(s)) continue;
    kept.push(s);
  }
  if (!kept.length) return '';
  return kept.join(' ').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Служебная директива модели самой себе, а не мысль о задаче.
 *
 * ── Дефект живого прогона (12.12.2026) ──────────────────────────────────
 * После включения fallback РП увидел в ленте:
 *
 *   Keep it reasonably concise but thorough. Avoid inventing actual data.
 *   Format: headers, bullets. Moderate length.
 *
 * Это разметка будущего ответа, а не работа над карточкой. В «Думаю»
 * она читается как мусор. Ловим узкий класс оборотов: указания по форме,
 * длине и запрету выдумывать — их модель пишет только себе.
 *
 * @param {string} seg — одно предложение
 * @returns {boolean} true — служебная директива, в ленту не идёт
 */
function looksLikeMetaTalk(seg) {
  const s = String(seg || '').trim();
  if (!s) return false;
  // ── Прямые указания по оформлению ─────────────────────────────────────
  if (/^(format|style|tone|structure|length|output|response)\s*:/i.test(s)) return true;
  if (/^(keep it|be (concise|brief|short|thorough|honest))\b/i.test(s)) return true;
  if (/^use\s+(markdown|headers|bullets|tables?|lists?|bold|code)/i.test(s)) return true;
  if (/^should\s+be\b/i.test(s)) return true;
  if (/^i (don'?t|do not) have access/i.test(s)) return true;
  if (/\b(be a hallucination|as if they'?re real|invent (tool|data|numbers))/i.test(s)) return true;
  // ── Императив в адрес себя: «Explain that…», «State that…» ────────────
  // Живой прогон 12.12.2026: «Explain that I can't see tender 2248 right
  // now — need data». Число в строке есть, поэтому фильтр конкретики её
  // пропускал, хотя это план ответа, а не работа.
  if (/^(explain|state|say|mention|note|tell|show|list|describe|answer|respond|clarify|emphasi[sz]e)\s+(that|how|what|which|why|the)\b/i.test(s)) {
    return true;
  }
  if (/^(best|better|good)\s+(response|answer|approach)\b/i.test(s)) return true;
  // ── Английский телеграфный стиль разметки ответа ───────────────────────
  // Живой прогон 12.12.2026: «Need likely CRM Асгард context?», «Could
  // mention "в CRM Асгард" maybe not necessary», «The user asks me to
  // check tender card 2248». Кириллица внутри есть (название CRM), поэтому
  // фильтр по алфавиту их пропускал. Начало с английского служебного
  // глагола или артикля — надёжный признак: рабочая мысль по-русски так
  // не начинается.
  if (/^(the|a|an|need|needs|must|should|could|would|might|will|can|may|let'?s|let me|it'?s|there'?s|this|that)\b/i.test(s)) {
    return true;
  }
  // ── Самопредставление в рассуждении ────────────────────────────────────
  // «I'm Мимир, an engineer-estimator for CRM Асгард.» — модель проговаривает
  // себе роль. Кириллицы в строке хватает, чтобы пройти русский фильтр, но
  // для РП это не мысль о задаче.
  if (/^i(?:'m| am)\s+(mimir|мимир|an?\s+(engineer|assistant|ai|model))/i.test(s)) return true;
  // «I'm playing Мимир…» — то же самое в другой форме.
  if (/^i(?:'m| am)\s+playing\b/i.test(s)) return true;
  // ── Связки планирования, а не факт о задаче ───────────────────────────
  // Живые прогоны 12.12.2026 дали: «But maybe the scenario expects…»,
  // «And note that I can't run them here», «Actually, I should be careful».
  // Это модель разговаривает сама с собой о том, как отвечать. Дискурсивный
  // маркер в начале предложения — надёжный признак: рабочая мысль о карточке
  // начинается с сущности («Смотрю ведомость…», «tender.get_card(2248)…»).
  if (/^(but|and|so|also|however|then|now|okay|ok|actually|maybe|perhaps|well|hmm)\b[\s,]/i.test(s)) {
    return true;
  }
  return false;
}

/**
 * Убрать из русской фразы служебные сегменты, оставив рабочую часть.
 *
 * ── Зачем (12.12.2026) ──────────────────────────────────────────────────
 * `russianOnly` пропускает фразу целиком, если в ней достаточно кириллицы.
 * Модель пишет в одном предложении и мысль, и план ответа:
 *
 *   «I'm Мимир, инженер-сметчик CRM Асгард.» — прошло (кириллица есть)
 *   «Explain that I can't see tender 2248 right now» — план, не работа
 *
 * Поэтому после русского фильтра режем сегменты-директивы по предложениям,
 * а не выбрасываем всю фразу: полезная часть остаётся.
 *
 * @param {string} text
 * @returns {string} фраза без служебных сегментов (может быть пустой)
 */
function dropMetaSegments(text) {
  const src = String(text || '').trim();
  if (!src) return '';
  const segments = src.split(/(?<=[.!?…])\s+/);
  const kept = [];
  for (const seg of segments) {
    const s = String(seg || '').trim();
    if (!s) continue;
    if (looksLikeMetaTalk(s)) continue;
    kept.push(s);
  }
  return kept.join(' ').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Есть ли в сегменте конкретика задачи, а не рассуждение о форме ответа.
 *
 * ── Почему этот фильтр в итоге НЕ применяется (12.12.2026) ──────────────
 * Идея была: пропускать в fallback только строки с числом или вызовом
 * инструмента, чтобы отсечь мета-текст. Живой прогон показал обратное —
 * под нож попала полезная работа: «сравнимость единиц измерения», «Pareto:
 * 20% позиций дают 80% затрат» (число есть, но это мысль), а мусор вида
 * «Explain that…» проходил, потому что в нём был номер тендера.
 *
 * Поэтому фильтр оставлен как справка и для будущих проверок, но в
 * `reasoningFallback` не вызывается: там чистятся только утечки промпта,
 * директивы оформления и обрывки без букв. Проще и без потерь.
 *
 * @param {string} seg
 * @returns {boolean} true — в мысли есть конкретика
 */
function looksLikeWorkTalk(seg) {
  const s = String(seg || '');
  if (!s) return false;
  // Число (номер тендера, сумма, объём, дата).
  if (/\d/.test(s)) return true;
  // Идентификатор: snake_case, dotted.call(, имя_файла.ext.
  if (/[A-Za-zа-яА-ЯёЁ]+[._][A-Za-zа-яА-ЯёЁ0-9]+/.test(s)) return true;
  // Имя сущности в кавычках — «ведомость объёмов», `read_file`.
  if (/[«"`][^»"`]{3,}[»"`]/.test(s)) return true;
  return false;
}

/**
 * Мысль без жёсткого порога кириллицы (12.12.2026, вариант B).
 *
 * ── Почему понадобился второй фильтр ────────────────────────────────────
 * `russianOnly` выбрасывает сегмент, если кириллицы в нём меньше 25 %.
 * На сложном вопросе deepseek думает вперемешку, и под нож шла полезная
 * русская мысль с кодами и латиницей:
 *
 *   «Почему: в смете/CRM 80% ложных отклонений — из-за единиц и аналогов»
 *
 * Здесь порог снят: сегмент остаётся, если в нём ЕСТЬ кириллица. Это
 * возвращает РП русские мысли, которые раньше терялись.
 *
 * ── Чего здесь НЕТ и почему ─────────────────────────────────────────────
 * Полностью английские мысли НЕ показываем. Живой прогон 12.12.2026 дал
 * в ленте «Need answer in Russian. Need generic. Final.» — это не мысли
 * о задаче, а разметка ответа, и заказчик запрещал мешанину. Для случая
 * «модель думает только по-английски» работает сторож тишины: через
 * 6 секунд РП видит «Думаю над задачей…», а не пустой блок.
 *
 * Чистим то, что РП читать незачем:
 *   • `looksLikePromptLeak` — цитаты собственных правил модели;
 *   • `looksLikeMetaTalk`   — план оформления ответа («Format: bullets»);
 *   • сегмент без букв      — обрывки нумерации «6.», «4. 5.».
 *
 * @param {string} text — фраза после сборки буфера
 * @returns {string} очищенный текст (может быть пустым)
 */
function reasoningFallback(text) {
  const src = String(text || '').trim();
  if (!src) return '';
  const segments = src.split(/(?<=[.!?…])\s+/);
  const kept = [];
  for (const seg of segments) {
    const s = String(seg || '').trim();
    if (!s) continue;
    // Обрывок нумерации: ни одной буквы — это не мысль.
    if (!/[A-Za-zа-яА-ЯёЁ]/.test(s)) continue;
    // ── Английская мысль БОЛЬШЕ НЕ ВЫБРАСЫВАЕТСЯ (17.12.2026) ────────────
    // Заказчик: «куда-то пропадают рассуждения; пусть они будут в любом
    // случае, даже на английском — главное, чтобы были». С effort=max
    // модель часто думает целиком по-английски, и жёсткий фильтр кириллицы
    // оставлял блок «Думаю» пустым. Теперь fallback пропускает мысль на
    // любом языке, вырезая только цитаты промпта и служебные директивы
    // («Format: bullets», «Explain that…»). Флаг fallback на фронте рисует
    // такую строку приглушённо, как техническую мысль.
    if (looksLikePromptLeak(s)) continue;
    if (looksLikeMetaTalk(s)) continue;
    kept.push(s);
  }
  if (!kept.length) return '';
  return kept.join(' ').replace(/\s{2,}/g, ' ').trim();
}

/**
 * ── Лимиты авто-контекста (А2, 18.11.2026) ────────────────────────────────
 * Требование заказчика: «зачем нужна кнопка документы, почему нельзя сделать
 * так же, как сделал курсор». Контекст грузится сам, без пилюли, поэтому
 * размер надо держать в рамках плана: до 10 файлов и до 90 тыс. символов.
 * Раньше было 5 / 60 тыс. — этих объёмов не хватало, чтобы ТЗ и ведомость
 * попали в один ход.
 */
const DOCS_MAX = 10;
// 90 000 → 600 000 (15.12.2026): при окне модели 1M прежний лимит отдавал
// фрагменты 10 документов и молча срезал остальное. Заказчик: «чтобы Мимир
// получал всё». Если комплект больше — остаток дочитывается read_file/search_files,
// а карта в промпте показывает, что ещё есть.
const DOCS_TOTAL_CHARS = parseInt(process.env.MIMIR_DOCS_TOTAL || '600000', 10);

/**
 * Роль документа по имени файла.
 * Отдельной колонки роли в БД нет, а фронту и приоритету загрузки она нужна:
 * в шапке чата показываем «ВОР / ТЗ / протокол», а полные тексты берём
 * сначала ведомость, потом ТЗ, потом протоколы — как в плане.
 */
function docRole(name) {
  const n = String(name || '').toLowerCase();
  // Дефектная ведомость — тот же класс, что ВОР: это объёмы работ.
  if (/дефектн/.test(n)) return 'vor';
  if (/ведомост|(^|[^а-яё])вор([^а-яё]|$)|объ[её]м/.test(n)) return 'vor';
  // ── Форма ТКП / «N. Форма…» = ведомость по роли (Денис / 2230, 07.12) ──
  // Имя «7. Форма тендерного предложения» раньше падало в other (вес 6) и
  // вылетало из автоконтекста (топ-10 / 90k). По сути это таблица объёмов —
  // грузим вместе с ВОР, не после писем.
  if (/форм\w*.*тендерн|тендерн\w*.*предложен|форм\w*.*ткп|(^|[^а-яё])ткп([^а-яё]|$)/.test(n)) {
    return 'vor';
  }
  if (/^\d+\s*[.\)]\s*форм/.test(n)) return 'vor';
  if (/(^|[^а-яё])тз([^а-яё]|$)|техзад|техническ\w*\s*задан/.test(n)) return 'tz';
  if (/протокол/.test(n)) return 'protocol';
  if (/смет|лср|кс-?\s?[23]/.test(n)) return 'smeta';
  if (/договор|контракт/.test(n)) return 'contract';
  if (/письм|исх\./.test(n)) return 'letter';
  return 'other';
}

/** Подпись роли для шапки чата. */
const DOC_ROLE_LABEL = {
  vor: 'ВОР',
  tz: 'ТЗ',
  protocol: 'протокол',
  smeta: 'смета',
  contract: 'договор',
  letter: 'письмо',
  other: 'прочее'
};

/** Вес роли: меньше — раньше в очереди на полный текст. */
const DOC_ROLE_WEIGHT = {
  vor: 0,
  tz: 1,
  protocol: 2,
  smeta: 3,
  contract: 4,
  letter: 5,
  other: 6
};

/**
 * ── Инструкция модели про предупреждения (В3, 18.11.2026) ─────────────────
 * Требование заказчика: «видишь противоречие, нулевой объём, расхождение
 * часов — скажи отдельной строкой». Строка начинается с маркера «⚑ ВНИМАНИЕ:»,
 * сервер вырезает её из ответа и отдаёт отдельным событием `concern` —
 * фронт рисует жёлтую плашку в ленте. Без инструкции модель такое просто
 * упоминает внутри разбора, и предупреждение тонет в тексте.
 */
const CONCERN_INSTRUCTION = '\n\n## ПРЕДУПРЕЖДЕНИЯ О ДАННЫХ\n'
  + 'Если в данных объекта видно проблему — противоречие между документами,\n'
  + 'нулевой объём у позиции, сумму часов больше плана, одинаковые документы\n'
  + '(возможный дубль) — выведи КАЖДУЮ такую находку ОТДЕЛЬНОЙ строкой,\n'
  + 'ровно в формате:\n'
  + '⚑ ВНИМАНИЕ: <что не так, с цифрами и номером позиции>\n'
  + 'Строка стоит в конце ответа, по одной находке на строку. Не вставляй\n'
  + 'маркер внутрь абзаца и не дублируй им обычные наблюдения: только то,\n'
  + 'что мешает считать. Если проблем нет — маркер не нужен вовсе.';

/**
 * Вынуть из ответа модели предупреждения о данных (В3, 18.11.2026).
 *
 * Требование РП: «видишь противоречие, нулевой объём, расхождение часов —
 * скажи отдельной строкой». Модель начинает такую строку с «⚑ ВНИМАНИЕ:»
 * (старый вариант — «[!]»), сервер вырезает её из тела ответа и отдаёт
 * отдельным SSE-событием `concern`. В тексте эти строки не остаются, иначе
 * предупреждение тонуло бы в разборе.
 *
 * @param {string} text — полный ответ модели
 * @returns {{text: string, concerns: string[]}}
 */
function extractConcerns(text) {
  const src = String(text || '');
  if (!src || (src.indexOf('⚑') === -1 && src.indexOf('[!]') === -1)) {
    return { text: src, concerns: [] };
  }
  // Маркер только в НАЧАЛЕ строки: «⚑ ВНИМАНИЕ: …», «⚑ …» или «[!] …».
  // Захватываем весь остаток строки, а префикс «ВНИМАНИЕ:» снимаем уже с
  // текста: в регэкспе необязательная группа отдаёт «:» в содержимое, и
  // пустой маркер превращался бы в плашку с двоеточием.
  const mark = /^\s*(?:⚑|\[!\])\s*(.*)$/;
  const keep = [];
  const concerns = [];
  for (const line of src.split('\n')) {
    const m = line.match(mark);
    if (m) {
      const t = String(m[1] || '')
        .replace(/^внимание\s*[:—–-]?\s*/i, '')
        .trim();
      // Маркер без содержательного текста — не находка. Одни знаки
      // препинания («:», «—») тоже отбрасываем.
      if (t && !/^[:;,.—–-]+$/.test(t)) concerns.push(t);
    } else {
      keep.push(line);
    }
  }
  if (!concerns.length) return { text: src, concerns: [] };
  // Хвостовые пустые строки после вырезания — убираем, чтобы ответ не
  // заканчивался «воздухом».
  const cleaned = keep.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\s+$/g, '');
  return { text: cleaned, concerns };
}

/**
 * Убрать из ответа РП технические отписки и внутреннюю кухню (17.12.2026).
 *
 * Требование заказчика: «он не с админом общается, а с пользователем — им
 * такое не нужно знать». Из переписки 1232 в ответ ушли абзацы:
 *
 *   «Служебная проверка: записи не было. Я не менял данные — все вызовы
 *    были GET…»
 *   «Повторное чтение всё же сделал… GET /api/warehouse/market/search → total: 7»
 *   «Попытка открыть карточку через GET /api/stock/product/4114/card → 404»
 *
 * Это не ответ на вопрос, а отчёт о вызовах. Вырезаем ТОЛЬКО явные
 * техно-абзацы (служебная проверка, перечень HTTP-вызовов, «ничего не
 * записано/не изменено», «все вызовы были GET»), чтобы не задеть полезный
 * текст с упоминанием адреса в контексте инструкции пользователю.
 *
 * @param {string} text — ответ модели
 * @returns {string} очищенный текст
 */
function stripTechNoise(text) {
  const src = String(text || '');
  if (!src) return src;
  // D-585 (21.12.2026): служебная строка «Уровень: L1 — …» в начале ответа.
  // Модель выводила её первой строкой («Уровень: L1 — приветствие, считать
  // нечего.») — РП видел служебную метку вместо ответа. Вырезаем строку
  // (и жирный вариант «**Уровень: L3** …»), если она стоит отдельной строкой.
  let cleaned = src.replace(/^[ \t]*(?:\*\*|__)?Уровень\s*[:—-]\s*L[123][^\n]*(?:\*\*|__)?[ \t]*\n?/gimu, '');
  cleaned = cleaned.replace(/\n[ \t]*(?:\*\*|__)?Уровень\s*[:—-]\s*L[123][^\n]*(?:\*\*|__)?[ \t]*(?=\n|$)/gimu, '');
  if (cleaned !== src) {
    cleaned = cleaned.replace(/^\s+/, '');
    if (!cleaned.trim()) return src; // не оставлять пустоту
    return stripTechNoise(cleaned);
  }
  // Абзацы (разделённые пустой строкой) — удаляем целиком, если абзац
  // состоит из служебной отписки. Строки не рвём, чтобы не крошить ответ.
  const paras = src.split(/\n{2,}/);
  const noise = [
    /служебн\w*[\s-]*проверк/i,
    /записи\s+не\s+было/i,
    /я\s+не\s+менял\s+данн/i,
    /все\s+вызовы\s+были\s+GET/i,
    /ничего\s+не\s+записан/i,
    /ничего\s+не\s+изменен/i,
    /подтверждать\s+нечего/i,
    /повторное\s+чтение\s+всё\s+же\s+сделал/i,
    /(?:^|\s)GET\s+\/api\//i,
    /(?:^|\s)POST\s+\/api\//i,
    /(?:^|\s)PUT\s+\/api\//i,
    /(?:^|\s)PATCH\s+\/api\//i,
    /(?:^|\s)DELETE\s+\/api\//i,
    /→\s*404\b/,
    /статус[е]?\s+404\b/i
  ];
  function isNoise(p) {
    const low = String(p || '').trim();
    if (!low) return false;
    let hits = 0;
    for (const re of noise) if (re.test(low)) hits += 1;
    // Один явный маркер «служебная проверка / записи не было» — уже шум;
    // 2+ менее явных совпадения (GET /api + 404) — тоже шум.
    if (/служебн\w*[\s-]*проверк|записи\s+не\s+было|я\s+не\s+менял\s+данн|все\s+вызовы\s+были\s+GET/i.test(low)) return true;
    return hits >= 2;
  }
  const kept = paras.filter((p) => !isNoise(p));
  if (!kept.length) return src;
  const out = kept.join('\n\n').trim();
  // Если от ответа остались только обрывки — лучше не отдавать шум, чем
  // пустоту: возвращаем исходный текст, если очистка убрала почти всё.
  return out || src;
}
/**
 * D-585 (21.12.2026): относится ли новый вопрос к теме старого L3-плана.
 *
 * Нужно, чтобы новый вопрос в той же беседе не продолжал старый разбор
 * (живой баг: в личном чате после 2272 на «Привет»/«Хосе» всплывала цель
 * 2272). Сравниваем значимые слова цели и вопроса; если пересечения нет и
 * явного id/номера нет — считаем новым разбором (fresh).
 *
 * @param {string|null|undefined} goal — цель сохранённого плана
 * @param {string} text — новый вопрос
 * @returns {boolean}
 */
function isSameResearchTopic(goal, text) {
  const g = String(goal || '').trim();
  if (!g) return true; // нет цели — сравнивать нечего
  const tokens = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е')
    .match(/[a-zа-я0-9]{3,}/g) || [];
  const gt = new Set(tokens(g));
  const tt = tokens(text);
  if (!tt.length) return false;
  for (const t of tt) if (gt.has(t)) return true;
  // Явный номер объекта (2272) — тоже признак той же темы.
  const ids = (g.match(/\b\d{3,}\b/g) || []);
  const tIds = (String(text || '').match(/\b\d{3,}\b/g) || []);
  return ids.some((id) => tIds.includes(id));
}

/**
 * D-580 (WP2-2.3): серверная проверка арифметики в ответе.
 *
 * Модель пишет «Итого 200 051», хотя слагаемые в той же таблице дают
 * 210 051, или путает базу накладных. Перед `done` разбираем только ЯВНЫЕ
 * равенства и строки «Итого/Себестоимость» в markdown-таблицах; при
 * расхождении ≥1 копейки добавляем concern с пересчётом. Текст ответа НЕ
 * переписываем — человек сам решает, где ошибка.
 *
 * @param {string} text — финальный ответ
 * @returns {string[]} concerns (тексты для ⚑ ВНИМАНИЕ)
 */
function verifyAnswerArithmetic(text) {
  const src = String(text || '');
  if (!src || src.length < 20) return [];
  const out = [];
  const centsOf = (rub) => Math.round(Number(rub) * 100);
  const fmt = (c) => (Math.round(c) / 100).toFixed(2).replace(/\.00$/, '').replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const numsIn = (s) => String(s || '').replace(/\u00a0/g, ' ').match(/-?\d[\d\s]*(?:[.,]\d{1,2})?/g) || [];
  const toNum = (s) => {
    const cleaned = String(s || '').replace(/\s+/g, '').replace(',', '.');
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  };

  // 1) Явные равенства: «210 051 + 15 000 = 200 051» / «1200 * 350 = 420 000».
  const eqRe = /((?:-?\d[\d\s]*(?:[.,]\d{1,2})?\s*[+*×]\s*)+-?\d[\d\s]*(?:[.,]\d{1,2})?)\s*=\s*(-?\d[\d\s]*(?:[.,]\d{1,2})?)/g;
  let m;
  let found = 0;
  while ((m = eqRe.exec(src)) && found < 5) {
    const left = m[1];
    const right = toNum(m[2]);
    if (right == null) continue;
    const terms = left.split('+').map((t) => toNum(t.trim()));
    // Поддерживаем только сложение и умножение простых чисел (не трогаем
    // проценты/скобки — их проверяет calc_check, а не эвристика).
    if (!terms.length || terms.some((t) => t == null)) continue;
    const sum = terms.reduce((a, b) => a + b, 0);
    if (Math.abs(centsOf(sum) - centsOf(right)) >= 1) {
      out.push('Арифметика: ' + left.trim().replace(/\s+/g, ' ') + ' = ' + fmt(centsOf(sum))
        + ', а в ответе ' + fmt(centsOf(right)) + '. Пересчитайте через calc_check.');
      found++;
    }
  }

  // 2) Markdown-таблицы: строки «Итого / Всего / Себестоимость» — сверяем с
  //    суммой числовых строк выше в той же таблице (та колонка, где есть цифры).
  const lines = src.split('\n');
  let tableRows = [];
  const flushTable = () => {
    if (tableRows.length >= 2) {
      // Берём ПОСЛЕДНЮЮ строку-итог с числом: заголовок таблицы тоже может
      // содержать слово «Сумма» («| Позиция | Сумма |»), но числа в нём нет.
      const totalCandidates = tableRows.filter((r) => !r.sep
        && /итого|всего|себестоимость|сумма/i.test(r.raw)
        && r.cells.some((c) => toNum(c) != null));
      const totalRow = totalCandidates[totalCandidates.length - 1] || null;
      if (totalRow) {
        // Колонка итога — та, где у строки «Итого» есть число (например, 2-я
        // «Сумма»), а не последняя «Примечание». Если чисел нет — последняя.
        let col = -1;
        for (let ci = totalRow.cells.length - 1; ci >= 0; ci--) {
          if (toNum(totalRow.cells[ci]) != null) { col = ci; break; }
        }
        const totalVal = col >= 0 ? toNum(totalRow.cells[col]) : null;
        if (totalVal != null) {
          const dataRows = tableRows.filter((r) => r !== totalRow && !r.sep);
          const vals = dataRows
            .map((r) => (r.cells[col] != null ? toNum(r.cells[col]) : null))
            .filter((v) => v != null);
          // Нужны минимум 2 числовые строки: иначе это не «таблица сумм», а
          // список (проверять сумму одной строки бессмысленно).
          if (vals.length >= 2) {
            const sum = vals.reduce((a, b) => a + b, 0);
            if (Math.abs(centsOf(sum) - centsOf(totalVal)) >= 1) {
              out.push('Арифметика таблицы: сумма строк = ' + fmt(centsOf(sum))
                + ', а в строке «' + totalRow.raw.trim().slice(0, 80) + '» указано ' + fmt(centsOf(totalVal))
                + '. Пересчитайте через calc_check.');
            }
          }
        }
      }
    }
    tableRows = [];
  };
  for (let i = 0; i <= lines.length; i++) {
    const line = lines[i] || '';
    const isRow = /^\s*\|.*\|\s*$/.test(line);
    if (!isRow) {
      flushTable();
      continue;
    }
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (!cells.length) continue;
    if (/^[-:\s|]+$/.test(line.replace(/\|/g, ''))) { tableRows.push({ raw: line, cells, last: '', sep: true }); continue; }
    tableRows.push({ raw: line, cells, last: cells[cells.length - 1] });
  }
  // Если и равенства, и таблица дали одинаковый concern — не дублируем.
  return [...new Set(out)].slice(0, 4);
}

/** Сколько живёт запрос на подтверждение, мс. Час — с запасом на «отошёл». */
const CONFIRM_TTL_MS = 60 * 60 * 1000;

/**
 * Лимиты vision-страниц (F-2, 18.11.2026).
 *
 * MAX_PAGES в самом инструменте — 10 страниц. Здесь те же 10 и 15 МБ
 * base64: это потолок одного запроса к провайдеру, дальше он отвечает
 * ошибкой размера, и весь ход пропадает. Лучше передать меньше страниц
 * и предупредить модель, чем потерять ответ целиком.
 */
const VISION_MAX_PAGES = 10;
const VISION_MAX_BASE64_MB = 15;

/**
 * Потолок одного результата инструмента в контексте модели.
 *
 * ── Почему токены, а не символы (15.12.2026) ────────────────────────────
 * Стоял `slice(0, 8000)` символов без маркера. Для кириллицы это ≈2 300
 * токенов, для JSON — ≈2 000; единого потолка не получалось, а главное —
 * модель не знала, что результат урезан.
 *
 * Замер на проде: `documents.ocr_text` в среднем 25 515 символов, максимум
 * 500 000; 2589 документов длиннее 3000. Требование заказчика: «нельзя,
 * чтобы Мимир не получал часть».
 *
 * 160 000 токенов ≈ 560 000 символов кириллицы — документ доезжает целиком
 * с запасом, при окне модели 1M бюджет хода (700k) не пробивается.
 */
// D-580 (WP2-2.7): было 160000 токенов ≈ 560 тыс. символов — один tool-вызов
// приносил в контекст пол-документа и съедал бюджет хода. Теперь 30 тыс.
// токенов (~105 тыс. символов) с пагинацией: продолжение — тем же инструментом
// по offset. Полный текст по-прежнему доступен постранично.
const TOOL_RESULT_TOKENS = parseInt(process.env.MIMIR_TOOL_RESULT_TOKENS || '30000', 10);
/** Символов на токен для кириллицы — тот же замер, что в context-budget. */
const CHARS_PER_TOKEN = 3.5;

/**
 * Ограничить результат инструмента бюджетом токенов с честным маркером.
 *
 * Маркер содержит адрес продолжения: без него модель считает ответ полным
 * и делает вывод по обрывку (класс дефекта «документ не вижу»).
 *
 * @param {string} resultStr — сырой ответ инструмента
 * @returns {string}
 */
function capToolResult(resultStr) {
  const s = String(resultStr == null ? '' : resultStr);
  const capChars = Math.max(1000, Math.round(TOOL_RESULT_TOKENS * CHARS_PER_TOKEN));
  if (s.length <= capChars) return s;
  return s.slice(0, capChars)
    + '\n…[обрезано: показано ' + capChars + ' из ' + s.length
    + ' символов. Продолжение — тот же инструмент с offset=' + capChars
    + ' либо read_file(source, id, offset=' + capChars + ')]';
}

/**
 * Есть ли на этом контуре колонка `mimir_conversations.summary`.
 * null — ещё не знаем. Проверка стоит одного запроса; без флага каждый
 * ход писал бы в лог одно и то же предупреждение о недостающей колонке
 * и хоронил настоящие ошибки в шуме.
 */
let summaryColumnState = null;

/**
 * Ожидающие подтверждения: id → { tool, args, conversationId, userId, at }.
 *
 * Почему память процесса, а не таблица: это короткоживущее состояние одного
 * хода диалога, а не данные. При рестарте оно теряется осознанно — клиент
 * присылает tool/args обратно, поэтому подтверждение не «зависает» навсегда.
 */
const PENDING_CONFIRMS = new Map();

/**
 * Идущие прогоны по беседам: conversation_id → { runId, startedAt }.
 *
 * ── Зачем в памяти, если есть таблица (15.12.2026) ──────────────────────
 * Проверка «есть ли running в БД» не атомарна: два запроса, пришедшие
 * одновременно, оба читают пустоту. На проде 15.12 это дало два прогона в
 * беседе 1272 (419 с 15:09:09 и 420 с 15:11:30). Захват Map синхронный —
 * до первого await, поэтому внутри процесса он разводит запросы надёжно.
 *
 * Таблица остаётся для межпроцессного случая и для журнала прогонов.
 * `resumeStaleRuns` при старте чистит и таблицу, и этот Map (процесс новый —
 * значит, идущих прогонов нет).
 */
const RUNNING_CONVERSATIONS = new Map();

/**
 * D-580: найти существующую сессию просчёта по объекту для /confirm.
 * В mimir_conversations нет колонок объекта, поэтому берём из pending_args
 * прогона (tender_id/pre_tender_id/work_id) и ищем последнюю сессию.
 */
async function sessionForConfirmCtx(db, c) {
  try {
    let r;
    if (c.tender_id) {
      r = (await db.query(
        `SELECT session_uid FROM tkp_quick_sessions WHERE tender_id = $1 ORDER BY updated_at DESC NULLS LAST, id DESC LIMIT 1`,
        [Number(c.tender_id)]
      )).rows[0];
    }
    if (!r && c.pre_tender_id) {
      r = (await db.query(
        `SELECT session_uid FROM tkp_quick_sessions WHERE pre_tender_id = $1 ORDER BY updated_at DESC NULLS LAST, id DESC LIMIT 1`,
        [Number(c.pre_tender_id)]
      )).rows[0];
    }
    if (!r && c.work_id) {
      r = (await db.query(
        `SELECT session_uid FROM tkp_quick_sessions WHERE parent_work_id = $1 ORDER BY updated_at DESC NULLS LAST, id DESC LIMIT 1`,
        [Number(c.work_id)]
      )).rows[0];
    }
    return (r && r.session_uid) ? String(r.session_uid) : null;
  } catch (_) { return null; }
}

/** Выкинуть протухшие подтверждения: иначе карта растёт вместе с uptime. */
function prunePendingConfirms() {
  const now = Date.now();
  for (const [id, v] of PENDING_CONFIRMS) {
    if (!v || now - Number(v.at || 0) > CONFIRM_TTL_MS) PENDING_CONFIRMS.delete(id);
  }
}

/**
 * Срезать «осиротевшие» результаты инструментов в начале истории.
 *
 * Зачем: сжатие оставляет последние 8 сообщений, и первым в срезе может
 * оказаться role='tool' — результат вызова, чей assistant.tool_calls уже
 * выброшен. OpenAI на таком отвечает 400 «tool message must be a response
 * to a preceding tool_calls», то есть весь ход падает. Дешевле выкинуть
 * пару осиротевших результатов, чем потерять ответ.
 *
 * @param {Array} messages — история для модели
 * @returns {Array} та же история без ведущих tool-сообщений
 */
function dropLeadingToolMessages(messages) {
  const list = Array.isArray(messages) ? messages.slice() : [];
  let i = 0;
  while (i < list.length && list[i] && list[i].role === 'tool') i++;
  return i ? list.slice(i) : list;
}

/**
 * Разобрать результат `read_file mode=pages` в блоки изображений.
 *
 * ── Зачем (F-2, 18.11.2026) ─────────────────────────────────────────────
 * Инструмент `read_file` в режиме `pages` отдаёт JSON с base64-страницами
 * по 200–500 КБ каждая. Роут раньше клал результат СТРОКОЙ с
 * `.slice(0, 8000)` — от картинок оставался заголовок JSON, и vision был
 * мёртв: модель отвечала «страниц не вижу» на любой чертёж.
 *
 * Теперь страницы вынимаются из JSON и уходят отдельным сообщением
 * блоками `image_url` (их понимает `aiProvider._convertContentForOpenAI`).
 * Лимиты обязательны: без них один PDF на 40 страниц вынесет окно модели
 * и кошелёк.
 *
 * @param {string} toolName — имя вызванного инструмента
 * @param {string} raw — сырой результат executeTool
 * @param {number} [budgetChars] — сколько символов base64 осталось на ВЕСЬ прогон
 * @returns {{pages:Array, blocks:Array, caption:string, dropped:number, used:number}|null}
 *   null — это не страницы; объект — что передать модели
 */
function extractPagesForVision(toolName, raw, budgetChars) {
  if (toolName !== 'read_file') return null;
  const s = String(raw || '');
  // Дешёвый отсев: без 'pages' в ответе и «{» в начале это обычный текст.
  if (s.length < 200 || s.charAt(0) !== '{' || s.indexOf('"pages"') < 0) return null;
  let parsed;
  try { parsed = JSON.parse(s); } catch (_) { return null; }
  if (!parsed || parsed.mode !== 'pages' || !Array.isArray(parsed.pages)) return null;

  const list = parsed.pages.filter((p) => p && p.base64);
  if (!list.length) return null;

  // Лимиты: 10 страниц и 15 МБ base64 в сумме. 15 МБ base64 ≈ 11 МБ
  // бинарника — это уже край для одного запроса; больше провайдер рвёт.
  //
  // ── Почему бюджет сквозной, а не на вызов ────────────────────────────
  // За один ход модель может прочитать несколько PDF подряд: три вызова по
  // 5 МБ каждый прошли бы локальный лимит, а вместе дали 15 МБ и больше —
  // запрос падал бы целиком, уже после того как страницы «переданы».
  const runBudget = Number.isFinite(Number(budgetChars))
    ? Math.max(0, Number(budgetChars))
    : VISION_MAX_BASE64_MB * 1024 * 1024;
  const maxBase64 = Math.min(runBudget, VISION_MAX_BASE64_MB * 1024 * 1024);
  const maxPages = Math.min(VISION_MAX_PAGES, list.length);
  const blocks = [];
  let used = 0;
  let dropped = 0;
  for (let i = 0; i < list.length; i += 1) {
    if (blocks.length >= maxPages) { dropped = list.length - blocks.length; break; }
    const b64 = String(list[i].base64);
    // Страница не влезает — не режем base64 (битая картинка хуже отсутствия)
    // и останавливаемся: следующие всё равно крупнее или такие же.
    if (used + b64.length > maxBase64) { dropped = list.length - blocks.length; break; }
    used += b64.length;
    blocks.push({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,' + b64 }
    });
  }
  if (!blocks.length) return null;

  const pagesText = blocks.length === 1 ? 'страница' : 'страниц';
  const caption = 'Изображения ' + blocks.length + ' ' + pagesText
    + ' из «' + String(parsed.name || 'документ') + '»'
    + ' (всего в файле ' + (Number(parsed.total_pages) || list.length) + ').'
    + ' Разбери схемы, штампы и чертежи по этим картинкам.';
  return { pages: blocks, blocks, caption, dropped, used };
}

/**
 * Разобрать ответ инструмента для записи в историю чата.
 *
 * ── Зачем (F-3, 18.11.2026) ─────────────────────────────────────────────
 * `/confirm` писал «Подтверждено» ДО разбора ответа, поэтому РП читал об
 * успехе даже когда инструмент отвечал `requires_confirm` (нет конвейера)
 * или `ok:false` (письмо не создано). Формулировка в истории должна
 * повторять факт, а не намерение.
 *
 * Виды ответа:
 *   not_implemented — «не реализовано», ничего не сделано;
 *   requires_confirm — инструмент снова просит подтверждение = не исполнен;
 *   error — `ok:false` / строка «не удалось:» / «не найдено:»;
 *   ok — есть `ok:true` либо ответ не JSON (инструмент вернул готовый текст
 *        вроде id письма); сюда же `status` из JSON для уточнения.
 *
 * @param {string} raw — ответ executeTool
 * @returns {{kind:string, detail?:string, message?:string}}
 */
/**
 * Человеческая сводка JSON-ответа инструмента — вместо дампа в чат.
 *
 * ── Зачем (дефект 04.12.2026, msg 3073) ──────────────────────────────────
 * Успешный инструмент отдаёт JSON с машинными полями (`ok`, `size`, `url`,
 * `download_url`, `mime`). Раньше он целиком дописывался в сообщение: РП
 * видел `"url":"/api/mimir-chat/agent-file?name=%D0%9F…"` и сырой объект.
 * На проде таких сообщений 40.
 *
 * Сводка берёт только смысл: что сделано, сколько, номер. Неизвестную
 * структуру не выдумывает — возвращает null, и вызывающий пишет текст
 * результата как есть.
 *
 * @param {string} raw — ответ инструмента
 * @returns {string|null}
 */
function summarizeToolJson(raw) {
  const s = String(raw || '').trim();
  if (!s || s.charAt(0) !== '{') return null;
  let j;
  try { j = JSON.parse(s); } catch (_) { return null; }
  if (!j || typeof j !== 'object') return null;

  // Поля, которые человеку не нужны: их печатать нельзя.
  const SKIP = new Set(['ok', 'url', 'download_url', 'mime', 'path', 'ext',
    'session_uid', 'tender_id', 'size']);

  const bits = [];
  if (j.message) bits.push(String(j.message));
  if (j.file) bits.push('файл: ' + String(j.file));
  if (j.notes_count != null) bits.push('заметок: ' + Number(j.notes_count));
  if (j.positions != null && typeof j.positions === 'object' && j.positions.total != null) {
    bits.push('позиций: ' + Number(j.positions.total));
  }
  if (j.version != null) bits.push('версия: ' + Number(j.version));

  // Числовые/строковые скаляры верхнего уровня — по одному на строку,
  // кроме служебных. Массивы и объекты в дамп не тащим: их смысл уже выше.
  for (const [k, v] of Object.entries(j)) {
    if (SKIP.has(k) || v == null) continue;
    if (typeof v === 'object') continue;
    if (k === 'message' || k === 'file' || k === 'version') continue;
    bits.push(k + ': ' + String(v));
  }

  const out = bits.filter(Boolean).join('\n');
  return out || null;
}

function classifyToolOutcome(raw) {
  const s = String(raw || '').trim();
  if (!s) return { kind: 'error', detail: 'инструмент вернул пустой ответ' };

  // Строковые отказы инструментов написаны одним стилем — по нему и решаем.
  //
  // `нельзя:` добавлено 01.12.2026: им отказывают ШЕСТЬ инструментов
  // (mimir-agent-tools.js: 8350, 8789, 9238, 9329, 9334, 9987), а классификатор
  // его не знал. Строка не начинается с `{`, parsed=null, и ниже возвращался
  // kind='ok' — в историю писалось «Выполнено действие», хотя инструмент
  // отказал. Факт на проде: msg 2749 «Выполнено действие «Сделать отчёт».
  // нельзя: произвольные отчёты по всей базе доступны руководителю ТО…»
  //
  // Квадратные скобки с кодом — новый формат ошибок (`[DB_SCHEMA]`, `[FILE_IO]`).
  // Без них та же история повторилась бы: `не удалось [КОД]: …` не начинается
  // с `{`, и отказ снова классифицировался бы как успех.
  if (/^(не удалось|не найдено|нельзя|отказано|запрещено|не требуется)(\s+\[[A-Z_]+\])?\s*:/i.test(s)) {
    return { kind: 'error', detail: s.slice(0, 2000) };
  }

  // ── Отказы в свободной форме (дефект 18.11.2026) ────────────────────
  // Часть инструментов пишет причину не с начала строки, а после контекста:
  //   'ТКП по тендеру #5: не найдено'
  //   'Сессия <uid>: смета не собрана — ...'
  //   'Сессия <uid>: смета есть, но итогов в ней нет ...'
  // Первая проверка такие строки не ловила (там двоеточие ПОСЛЕ «не найдено»),
  // поэтому классификатор ставил kind='ok', и /confirm писал «Выполнено
  // действие «Собрать смету»» при отсутствующей смете. РП видел успех там,
  // где ничего не случилось — то же самое, что чинили в F-3, только с другой
  // стороны.
  //
  // Ищем маркеры отказа в любом месте короткой текстовой строки. Ограничение
  // длины (2000) важно: настоящий отчёт с этими словами внутри будет длинным,
  // и мы не хотим принять его за отказ.
  if (!s.startsWith('{') && !s.startsWith('[') && s.length < 2000
      && /(не\s+найдено|не\s+удалось|смета\s+не\s+собрана|итог\S*\s+в\s+ней\s+нет|не\s+создан|не\s+реализовано|нет\s+доступа|не\s+существует)/i.test(s)) {
    return { kind: 'error', detail: s.slice(0, 2000) };
  }

  let parsed = null;
  if (s.charAt(0) === '{' || s.charAt(0) === '[') {
    try { parsed = JSON.parse(s); } catch (_) { parsed = null; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    // Не JSON — считаем, что инструмент отдал содержательный текст.
    return { kind: 'ok', detail: s };
  }

  const status = String(parsed.status || '').toLowerCase();
  if (status === 'not_implemented') {
    return {
      kind: 'not_implemented',
      detail: parsed.message || 'не реализовано в этой версии'
    };
  }
  if (status === 'requires_confirm') {
    return {
      kind: 'requires_confirm',
      detail: parsed.message || 'инструмент просит подтверждение вместо исполнения'
    };
  }
  if (parsed.ok === false) {
    const why = parsed.message || parsed.error || 'причина не указана';
    // Частичный успех: письмо создано, но номер не выдан (`letter_id` есть).
    // Писать «НЕ выполнено» было бы такой же неправдой, как «Подтверждено»:
    // запись в базе есть. Отдаём отдельный вид с фактическим текстом.
    if (parsed.letter_id || parsed.tkp_id || parsed.document_id) {
      return { kind: 'partial', detail: String(why).slice(0, 2000) };
    }
    return { kind: 'error', detail: String(why).slice(0, 2000) };
  }

  // Успех: в историю — человеческое сообщение инструмента, если оно есть.
  const message = parsed.message ? String(parsed.message) : '';
  return {
    kind: status || 'ok',
    message: message || null,
    // detail — ПОЛНЫЙ ответ: в нём id созданного документа и суммы. Следующий
    // ход модели должен видеть «ТКП #1234», а не только «ТКП создан».
    detail: s
  };
}

/**
 * Продолжить агентский цикл после подтверждения РП (этап 0м).
 *
 * ── Дефект, который это чинит ───────────────────────────────────────────
 * `/confirm` выполнял инструмент, писал строку в историю и возвращал ответ.
 * Модель заново НЕ вызывалась. РП подтверждал «Создать Excel» и видел
 * «Выполнено» — и тишину, пока сам не спросит «ну что?». В Cursor иначе:
 * подтвердил → агент продолжает, показывает следующий шаг и финальный ответ.
 *
 * ── Почему не копируем цикл из `/message` ───────────────────────────────
 * Цикл `/message` — это ~250 строк: бюджет картинок, поиск, сжатие контекста,
 * запись в журнал. Копия разошлась бы с ним при первой правке. Здесь
 * короткий ДОГОНЯЮЩИЙ проход: результат уже выполненного инструмента кладём
 * в историю как `role:'tool'` и просим модель сказать, что дальше. Если она
 * хочет ещё действие — отдаём новую карточку подтверждения.
 *
 * @param {object} p
 * @param {object} p.db
 * @param {object} p.user
 * @param {number} p.conversationId
 * @param {object} p.ref — { tender_id, pre_tender_id, work_id }
 * @param {string} p.tool — имя выполненного инструмента
 * @param {string} p.callId — id вызова из ответа модели (парится с role:'tool')
 * @param {string} p.resultStr — фактический результат инструмента
 * @param {(ev:object)=>void} p.send — отправка SSE-события
 * @param {object} p.log — логгер запроса
 * @returns {Promise<{finalText:string, pendingConfirm:object|null, steps:number}>}
 */
async function runAfterConfirm(p) {
  const { db, user, conversationId, ref, tool, callId, resultStr, send, log } = p;
  const OUT = { finalText: '', pendingConfirm: null, steps: 0 };
  if (!conversationId) return OUT;

  // ── История для модели ──────────────────────────────────────────────────
  // Берём последние сообщения беседы. Именно из базы, а не из памяти: после
  // рестарта карта подтверждений пуста, а история цела — так продолжение
  // работает и после выкатки.
  let hist = [];
  try {
    const rows = (await db.query(
      `SELECT role, content FROM mimir_messages
        WHERE conversation_id = $1 ORDER BY id DESC LIMIT $2`,
      [conversationId, mimirChat.MAX_HISTORY || 30]
    )).rows;
    hist = rows.reverse().map((r) => ({
      role: r.role === 'assistant' ? 'assistant' : (r.role === 'system' ? 'system' : 'user'),
      content: String(r.content || '')
    }));
  } catch (e) {
    log && log.warn({ err: e.message }, '[mimir-chat] confirm: история не прочитана');
    return OUT;
  }
  const messages = dropLeadingToolMessages(hist);

  // ── Промпт ─────────────────────────────────────────────────────────────
  let system = '';
  try {
    const ctx = await mimirChat.loadContext(db, ref);
    const built = await mimirChat.buildSystemPrompt(Object.assign({}, ctx, {
      user, mode: 'confirm-continue'
    }));
    system = (built && (built.system || built)) || '';
  } catch (_) { system = ''; }

  // ── Протокол: ассистент попросил вызов, инструмент его выполнил ────────
  // Без парного `role:'tool'` с тем же id провайдер отвечает 400 — поэтому
  // callId обязателен. Если его нет (старый формат), подставляем синтетический.
  const tid = String(callId || ('call_' + tool + '_' + Date.now()));
  messages.push({
    role: 'assistant',
    content: null,
    tool_calls: [{ id: tid, type: 'function', function: { name: tool, arguments: '{}' } }]
  });
  messages.push({
    role: 'tool',
    tool_call_id: tid,
    content: String(resultStr || '').slice(0, 12000)
  });
  messages.push({
    role: 'user',
    content: 'Действие «' + confirmTitle(tool) + '» выполнено. '
      + 'ПРЕЖДЕ ЧЕМ отвечать РП: проверь фактическое состояние (verify_card_write '
      + 'или повторное чтение нужного адреса), что запись реально легла. '
      + 'Затем коротко скажи РП, что сделано (с числами и id из результата), '
      + 'и что предлагаешь дальше. Если нужно ещё действие — попроси инструмент. '
      + 'Если проверка показала, что запись не легла — скажи это прямо, не пиши «готово».'
  });

  const tools = agentTools.getToolDefinitions();

  // ── Один догоняющий виток. Больше не нужно: следующий шаг либо текст,
  // либо новая карточка подтверждения (её обработает уже свой /confirm).
  try {
    send({ type: 'phase', stage: 'continue', tool });
    const stream = await aiProvider.stream({
      system,
      messages,
      tools,
      maxTokens: 4000,
      temperature: 0.3,
      model: mimirChat.MODEL,
      // Короткий ответ после действия: reasoning только съест бюджет
      // (класс дефекта 19–20.10: пустой content при малом maxTokens).
      reasoning: { enabled: false }
    });
    let textOut = '';
    let calls = null;
    for await (const chunk of aiProvider.parseStream(stream, 'routerai')) {
      if (chunk.type === 'text' && chunk.content) {
        textOut += chunk.content;
        send({ type: 'delta', text: chunk.content });
      } else if (chunk.type === 'tool_calls' && Array.isArray(chunk.toolCalls)) {
        calls = chunk.toolCalls;
      }
    }
    // ── D-580 (WP2-2.6): verify-гейт после /confirm ─────────────────────
    // Раньше гейт работал только в `/message`, а `/confirm` — нет: модель
    // после подтверждения писала «Готово» без проверки фактического
    // состояния. Теперь: если в тексте заявлен успех и проверки не было,
    // делаем ОДИН проход с требованием проверить (verify_card_write /
    // повторное чтение), и только потом отдаём финальный текст.
    let verifiedAfterConfirm = false;
    try {
      const vg = require('../services/mimir-verify-gate');
      if (vg.isVerifyRead(tool) || vg.isSelfVerified(tool)) verifiedAfterConfirm = true;
      if (!calls && vg.confirmNeedsVerify(textOut, verifiedAfterConfirm)) {
        const nudgeMsgs = messages.concat([
          { role: 'assistant', content: textOut || null },
          {
            role: 'user',
            content: '[СЛУЖЕБНО] Ты сказал, что действие выполнено, но НЕ проверил, '
              + 'что оно реально записалось. Вызови verify_card_write по tender_id / '
              + 'session_uid или прочитай нужный адрес и только потом отвечай РП. '
              + 'Если проверка покажет, что не записалось — скажи это прямо.'
          }
        ]);
        const stream2 = await aiProvider.stream({
          system, messages: nudgeMsgs, tools, maxTokens: 4000, temperature: 0.3,
          model: mimirChat.MODEL, reasoning: { enabled: false }
        });
        let text2 = '';
        let calls2 = null;
        for await (const chunk of aiProvider.parseStream(stream2, 'routerai')) {
          if (chunk.type === 'text' && chunk.content) text2 += chunk.content;
          else if (chunk.type === 'tool_calls' && Array.isArray(chunk.toolCalls)) calls2 = chunk.toolCalls;
        }
        if (calls2 && calls2.length) {
          textOut = '';
          calls = calls2;
          OUT.finalText = '';
          OUT.steps = 2;
        } else if (text2) {
          textOut = text2;
          OUT.steps = 2;
        }
      }
    } catch (e) {
      log && log.warn && log.warn({ err: e.message }, '[mimir-chat] confirm verify-gate');
    }
    OUT.finalText = textOut;
    if (!OUT.steps) OUT.steps = 1;

    // Модель хочет ещё действие — готовая карточка, без второго витка.
    if (calls && calls.length) {
      const tc = calls[0];
      const name = tc.function && tc.function.name;
      let args = {};
      try {
        args = typeof tc.function?.arguments === 'string'
          ? JSON.parse(tc.function.arguments || '{}') : (tc.function?.arguments || {});
      } catch (_) { args = {}; }
      if (name && agentTools.WRITE_TOOLS.has(name)
        && !agentTools.NOT_IMPLEMENTED_WRITE_TOOLS.has(name)) {
        // ── Режим подтверждений читается и здесь (03.12.2026) ─────────────
        // Дефект этапа 29: режим смотрели только в `/message`, а второй ход
        // идёт после `/confirm` — и карточка вылезала снова даже при
        // `never`. Поэтому режим спрашиваем и в продолжении. `send` здесь
        // пустая заглушка, но карточку клиент получает в ответе `/confirm`
        // (`next_confirm`), так что решение всё равно доходит до РП.
        let mode2 = 'always';
        try {
          const cmSvc2 = require('../services/mimir-confirm-mode');
          mode2 = await cmSvc2.getMode(db, user && user.id);
          if (!cmSvc2.needsConfirm(mode2, name, true)) {
            // Режим разрешает действие без карточки: исполняем сразу и
            // отдаём текст, чтобы цикл не оборвался на «ждёт подтверждения».
            let directRes;
            try {
              directRes = await agentTools.executeTool(db, user, name, args, {});
            } catch (e2) {
              directRes = 'не удалось: ' + (e2 && e2.message ? e2.message : 'неизвестная ошибка');
            }
            log && log.info({ tool: name, mode: mode2 },
              '[mimir-chat] confirm-продолжение без карточки по режиму');
            OUT.finalText = String(OUT.finalText || '') + '\n'
              + String(directRes == null ? '' : directRes);
            return OUT;
          }
        } catch (_) { mode2 = 'always'; }
        prunePendingConfirms();
        const id = 'c' + Date.now() + Math.random().toString(36).slice(2, 8);
        const detail = confirmDetails(name, args);
        PENDING_CONFIRMS.set(id, {
          tool: name, args, conversationId,
          userId: Number(user && user.id) || null, at: Date.now()
        });
        OUT.pendingConfirm = { id, tool: name };
        send({
          type: 'confirm',
          id,
          tool: name,
          title: confirmTitle(name),
          summary: detail.summary,
          lines: detail.lines,
          details: [detail.summary].concat(detail.lines.map((l) => l.k + ': ' + l.v))
            .join('\n').slice(0, 600),
          actions: confirmActions(name)
        });
      }
    }
  } catch (e) {
    // Продолжение не удалось — это НЕ повод скрыть результат действия.
    // Результат уже в истории, РП его видит; честно говорим, почему молчим.
    log && log.warn({ err: e.message }, '[mimir-chat] confirm: продолжение не удалось');
    send({ type: 'phase', stage: 'continue_failed', reason: String(e.message || '').slice(0, 200) });
  }
  return OUT;
}

/**
 *
 * ── Зачем ───────────────────────────────────────────────────────────────
 * Миграция V501 создала таблицу, но обращений к ней не было ни одного: на
 * проде 0 строк. Состояние хода жило только в памяти процесса, поэтому по
 * логам нельзя было понять, где именно встал длинный разбор, а после
 * рестарта прогон «исчезал» без следа.
 *
 * Пишем минимально и без риска для ответа: любая ошибка журнала глушится,
 * а отсутствие таблицы (неприменённая миграция) выключает записи ОДИН раз,
 * чтобы не сыпать предупреждением на каждый ход.
 */
let chatRunsState = null; // null — не знаем, true — есть, false — таблицы нет

/**
 * Создать запись прогона.
 * @returns {Promise<number|null>} id прогона или null, если журнал недоступен
 */
async function startChatRun(db, log, { conversationId, userId, tenderId, preTenderId }) {
  if (chatRunsState === false) return null;
  try {
    const ins = await db.query(
      `INSERT INTO mimir_chat_runs
         (conversation_id, user_id, tender_id, pre_tender_id, status, pid, started_at)
       VALUES ($1,$2,$3,$4,'running',pg_backend_pid(),NOW())
       RETURNING id`,
      [conversationId || 0, userId || 0, tenderId || null, preTenderId || null]
    );
    chatRunsState = true;
    return ins.rows[0] ? Number(ins.rows[0].id) : null;
  } catch (e) {
    // 42P01 = нет таблицы: миграция не применена. Остальные ошибки — разовые.
    if (String(e.code || '') === '42P01') {
      chatRunsState = false;
      if (log && log.warn) {
        log.warn('[mimir-chat] таблицы mimir_chat_runs нет — журнал прогонов выключен (нужна V501)');
      }
    } else if (log && log.warn) {
      log.warn({ err: e.message }, '[mimir-chat] run start');
    }
    return null;
  }
}

/** Обновить шаг прогона. Ошибки глушим: журнал не должен валить ответ. */
async function touchChatRun(db, log, runId, patch) {
  if (!runId || chatRunsState === false) return;
  // D-580 (WP4): после db.end при shutdown или во время drain не шумим
  // таймаутами пула — это ожидаемый конец жизни процесса.
  if (DRAINING) return;
  const p = patch || {};
  const sets = [];
  const vals = [runId];
  const put = (expr, value) => {
    vals.push(value);
    sets.push(expr + ' = $' + vals.length);
  };
  if (p.step != null) put('step', Number(p.step) || 0);
  if (p.status != null) put('status', String(p.status));
  if (p.pendingTool !== undefined) put('pending_tool', p.pendingTool);
  if (p.pendingArgs !== undefined) put('pending_args', p.pendingArgs == null ? null : JSON.stringify(p.pendingArgs));
  if (p.pendingConfirmId !== undefined) put('pending_confirm_id', p.pendingConfirmId);
  if (p.errorText !== undefined) put('error_text', p.errorText);
  if (p.finished) {
    sets.push('finished_at = NOW()');
    sets.push('pid = NULL');
  }
  if (!sets.length) return;
  sets.push('updated_at = NOW()');
  // pending_args — jsonb: параметр приводим к типу, значение остаётся $n.
  const sql = 'UPDATE mimir_chat_runs SET '
    + sets.map((s) => (s.indexOf('pending_args') === 0 ? s + '::jsonb' : s)).join(', ')
    + ' WHERE id = $1';
  try {
    await db.query(sql, vals);
  } catch (e) {
    if (log && log.warn) log.warn({ err: e.message }, '[mimir-chat] run update');
  }
}

/**
 * Найти прогоны, зависшие в `running` после падения/рестарта, и пометить их
 * `interrupted`. Требование РП: «если деплой или рестарт — он не должен
 * упасть, как восстановилось, продолжил работу там где остановился».
 *
 * Правила те же, что в `analyze-job.isStale`: сначала смотрим pid — если
 * процесса нет, прогон мёртв; если pid жив (например, тот же процесс после
 * перезапуска воркеров) — решает возраст старше 5 минут.
 *
 * @param {object} db
 * @param {object} [log]
 * @returns {Promise<{interrupted:number}>}
 */
/**
 * Знать, жив ли прогон (16.12.2026).
 *
 * ── Почему переделано ────────────────────────────────────────────────
 * В `mimir_chat_runs.pid` пишется `pg_backend_pid()` — PID соединения
 * Postgres, а не процесса Node. Проверять его через `process.kill` нельзя:
 * PID Postgres почти всегда существует (другое соединение того же пула),
 * поэтому мёртвый прогон выглядел живым.
 *
 * Достоверный признак для одного процесса Node — `RUNNING_CONVERSATIONS`:
 * захват делается синхронно до первого await и снимается в finally. Если
 * прогон в таблице `running`, а его беседы НЕТ в локе (или runId другой) —
 * прогон мёртв: процесс перезапустили (деплой 17:15:09, прогон 439) или
 * ход оборвался.
 *
 * @param {object} row — строка mimir_chat_runs
 * @returns {boolean}
 */
function runIsAlive(row) {
  const convId = Number(row && row.conversation_id) || 0;
  const runId = Number(row && row.id) || 0;
  if (!convId) return false;
  const lock = RUNNING_CONVERSATIONS.get(convId);
  if (!lock) return false;
  // У лока может ещё не быть runId в самый первый момент старта, но если
  // runId уже записан — должен совпадать с этим прогоном.
  if (lock.runId != null && Number(lock.runId) !== runId) return false;
  return true;
}

/**
 * Найти зависшие прогоны и пометить их `interrupted` (без сброса локов).
 * Используется и на старте сервиса, и периодическим sweeper'ом.
 */
async function sweepStaleRuns(db, log) {
  const logger = log || { warn: () => {}, info: () => {} };
  // Жёсткий потолок возраста: прогон чата — минуты. Час без обновления
  // означает, что либо завис в провайдере, либо это остаток прошлого процесса.
  const HARD_STALE_MIN = 60;
  try {
    const r = await db.query(
      `SELECT id, pid, started_at, updated_at, conversation_id,
              EXTRACT(EPOCH FROM (NOW() - updated_at)) / 60 AS stale_min
         FROM mimir_chat_runs
        WHERE status = 'running'`
    );
    const dead = [];
    for (const row of r.rows || []) {
      const staleMin = Number(row.stale_min) || 0;
      // Жив только если этот процесс реально держит лок беседы на этот runId.
      let isDead = !runIsAlive(row);
      if (staleMin > HARD_STALE_MIN) isDead = true;
      if (isDead) dead.push(row.id);
    }

    // ── Висящие `awaiting_user`/`awaiting_confirm` (15.12.2026) ──────────
    // Порог — час без обновлений. Подтверждения живут в памяти процесса:
    // после рестарта карточка уже не сработает.
    try {
      const stuck = await db.query(
        `SELECT id, conversation_id FROM mimir_chat_runs
          WHERE status IN ('awaiting_user','awaiting_confirm')
            AND updated_at < NOW() - INTERVAL '60 minutes'`
      );
      for (const row of stuck.rows || []) dead.push(Number(row.id));
    } catch (_) { /* нет статусов — не критично */ }

    if (!dead.length) {
      logger.info('[mimir-chat] зависших прогонов не найдено');
      return { interrupted: 0 };
    }
    const upd = await db.query(
      `UPDATE mimir_chat_runs
          SET status = 'interrupted',
              error_text = COALESCE(error_text, 'Прогон прерван рестартом сервиса'),
              finished_at = NOW(),
              pid = NULL,
              updated_at = NOW()
        WHERE id = ANY($1::bigint[])
        RETURNING id, conversation_id`,
      [dead]
    );
    const n = upd.rowCount || 0;
    if (n > 0) {
      logger.warn('[mimir-chat] помечено interrupted: ' + n + ' прогонов (ids: '
        + dead.slice(0, 20).join(', ') + ')');
    }

    // ── Пустые assistant-строки этих прогонов (15.12.2026) ───────────────
    // Placeholder создаётся на старте хода. Если процесс умер, он остаётся
    // ПУСТЫМ НАВСЕГДА. Пишем честный текст, а не удаляем строку.
    const convIds = Array.from(new Set((upd.rows || [])
      .map((row2) => Number(row2.conversation_id)).filter(Boolean)));
    if (convIds.length) {
      try {
        // ── Заполняем пустой ответ и при сохранённых частичных шагах ─────
        // 16.12.2026: мысли (metadata.steps) теперь пишутся по ходу хода,
        // поэтому у оборванного прогона metadata уже не '{}'. Раньше условие
        // `metadata = '{}'` не срабатывало, и строка оставалась пустой.
        // Не трогаем только те, у которых есть хоть какой-то текст.
        const filled = await db.query(
          `UPDATE mimir_messages
              SET content = 'Ответ прерван перезапуском сервиса — данные и файлы '
                          || 'чата сохранены. Повторите вопрос.'
            WHERE conversation_id = ANY($1::bigint[])
              AND role = 'assistant'
              AND COALESCE(content, '') = ''
            RETURNING id`,
          [convIds]
        );
        if ((filled.rowCount || 0) > 0) {
          logger.warn('[mimir-chat] заполнено пустых ответов: ' + filled.rowCount);
        }
      } catch (e) {
        logger.warn('[mimir-chat] пустые ответы не заполнены: ' + e.message);
      }
    }

    return { interrupted: n };
  } catch (e) {
    // Нет таблицы — журнал не подключён, это не повод шуметь.
    if (String(e.code || '') !== '42P01') {
      logger.warn('[mimir-chat] sweepStaleRuns: ' + e.message);
    }
    return { interrupted: 0 };
  } finally {
    // D-580 (WP1-1.3): закрываем и трассы — по мёртвым run_id и по возрасту.
    // Раньше sweeper трогал только mimir_chat_runs, и трассы навсегда
    // оставались `running`/`awaiting_confirm` на экране «Прогоны Мимира».
    try {
      const tracesSvc = require('../services/mimir-chat-traces');
      await tracesSvc.sweepStaleTraces(db, logger);
    } catch (_) { /* журнал не валит sweeper */ }
    // D-580 (WP5): pending старше 30 минут → cancelled (честно: не обработано).
    try {
      const inbox = require('../services/mimir-inbox');
      const n = await inbox.expireOld(db);
      if (n > 0) logger.warn('[mimir-chat] inbox: отменено протухших pending ' + n);
    } catch (_) { /* inbox не валит sweeper */ }
  }
}

async function resumeStaleRuns(db, log) {
  // Процесс новый — идущих прогонов в этом Node быть не может. Сбрасываем
  // in-memory лок, иначе беседа, где ответ оборвался рестартом, навсегда
  // отдавала бы 409 и «Мимир отвечает» без конца.
  RUNNING_CONVERSATIONS.clear();
  DRAINING = false;
  return sweepStaleRuns(db, log);
}

/**
 * D-580 (WP1-1.3): graceful drain при остановке сервиса.
 *
 * Факты: shutdown (`src/index.js`) рвал SSE без ожидания, 11 interrupted из 66;
 * `/api/health` не знал, сколько чатов сейчас отвечает; деплой перезапускал
 * сервис посреди L3-разбора. Теперь:
 *  - `DRAINING=true` → новые `/message` получают 503 SERVICE_DRAINING;
 *  - `waitForChatRunsIdle(ms)` ждёт завершения активных ходов (bounded);
 *  - `interruptActiveOnShutdown()` честно помечает незавершённые прогоны и
 *    трассы `interrupted` ДО `db.end`.
 */
let DRAINING = false;

function activeChatRunCount() {
  return RUNNING_CONVERSATIONS.size;
}

function isDraining() {
  return DRAINING;
}

function setDraining(v) {
  DRAINING = !!v;
}

function waitForChatRunsIdle(maxMs) {
  const limit = Math.max(0, Number(maxMs) || 0);
  if (!RUNNING_CONVERSATIONS.size) return Promise.resolve(true);
  const started = Date.now();
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (!RUNNING_CONVERSATIONS.size) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - started >= limit) {
        clearInterval(timer);
        resolve(false);
      }
    }, 150);
    if (timer.unref) timer.unref();
  });
}

/**
 * Честно закрыть всё, что не успело завершиться при остановке процесса.
 * Помечает активные беседы (локи) как interrupted и закрывает прогоны/трассы.
 */
async function interruptActiveOnShutdown(db, log) {
  const logger = log || { warn: () => {}, info: () => {} };
  const active = Array.from(RUNNING_CONVERSATIONS.entries());
  RUNNING_CONVERSATIONS.clear();
  if (!db || !active.length) return { interrupted: 0 };
  let n = 0;
  for (const [convId, info] of active) {
    try {
      if (info && info.runId) {
        const r = await db.query(
          `UPDATE mimir_chat_runs
              SET status = 'interrupted',
                  error_text = COALESCE(error_text, 'Сервис остановлен — ответ прерван'),
                  finished_at = COALESCE(finished_at, NOW()),
                  pid = NULL, updated_at = NOW()
            WHERE id = $1 AND status IN ('running','awaiting_confirm','awaiting_user')`,
          [Number(info.runId)]
        );
        n += r.rowCount || 0;
      }
    } catch (e) {
      if (String(e.code || '') !== '42P01') logger.warn('[mimir-chat] shutdown run ' + info.runId + ': ' + e.message);
    }
    try {
      await db.query(
        `UPDATE mimir_chat_traces
            SET status = 'interrupted',
                error_text = COALESCE(error_text, 'Сервис остановлен — ответ прерван'),
                finished_at = COALESCE(finished_at, NOW()), updated_at = NOW()
          WHERE conversation_id = $1 AND status IN ('running','awaiting_confirm','awaiting_user')`,
        [Number(convId)]
      );
    } catch (_) { /* нет таблицы — не критично */ }
  }
  return { interrupted: n };
}

module.exports = async function mimirChatRoutes(fastify, opts) {
  // У этого проекта БД висит на инстансе fastify (`fastify.db`), а не в opts:
  // другие роуты делают `const db = fastify.db`. С `opts.db` роут падал на
  // регистрации в 404 — проверено на /api/mimir-chat/context (15.11.2026).
  const db = fastify.db || (opts && opts.db);

  /**
   * Токен из запроса — для инструментов, которым нужен HTTP-слой.
   *
   * `send_letter` с `send_email:true` вызывает `fastify.inject` на
   * `/api/letter/:id/send-email` от имени того же пользователя, чтобы RBAC
   * и выбор личного ящика совпадали с ручной отправкой. Раньше токен
   * подставлялся из `a.__token`, но этот аргумент никогда не заполнялся —
   * вместе с `db.__fastify` это делало отправку недостижимой.
   */
  function authTokenFromReq(request) {
    const h = request && request.headers && request.headers.authorization;
    if (h && /^bearer\s+/i.test(h)) return String(h).replace(/^bearer\s+/i, '').trim();
    if (request && request.query && request.query.token) return String(request.query.token);
    return '';
  }

  // Роли — как в базе (верхний регистр). Прежний список в нижнем регистре не
  // совпадал ни с одной ролью, и чат был доступен только ADMIN.
  //
  // 01.12.2026: добавлены офис-менеджер, бухгалтерия, кадры, закупки,
  // кладовщик и главный инженер. Права НЕ расширены — доступ к объектам
  // по-прежнему решает applyRBAC в mimir-schema.js (РП видит свои, ТО — все).
  // Расширен только вход в чат: без него эти роли не могли попросить письмо
  // или проверить склад, хотя инструменты для них есть.
  // ── Роли входа — из единого источника (15.12.2026) ──────────────────
  // Списки `ROLES` и `SEE_ALL_ROLES` дублировались здесь и в
  // `mimir-agent-tools.js`, и это уже дало расхождение: `mimir-data.js` не
  // считал `TO` полным доступом, а чат считал. Теперь один модуль.
  const access = require('../services/mimir-access');
  const ROLES = access.CHAT_ROLES;
  const SEE_ALL_ROLES = access.SEE_ALL_ROLES;
  /** Полный доступ по роли (без запросов к БД). Роль — в верхнем регистре. */
  const seesAll = (role) => access.seesAll(role);
  // ── Роли с полным доступом ко всем объектам (пункт a6-roles плана) ───────
  // Требование: «ТО видит ВСЕ тендеры, работы, заявки. РП — только свои и
  // дежурные». До этой правки полный доступ давало ТОЛЬКО дежурство: замер на
  // проде 18.11.2026 — активных тендеров 31, у HEAD_TO (id 3460) в `/chats`
  // видно 2 (свои). Роль ТО/HEAD_TO в проверках не участвовала вовсе, хотя
  // именно ТО ведёт просчёты по всем тендерам.
  // Обоснование: ТО и руководство ведут все просчёты, а не только свои —
  // это же правило в pm-duty.js:29 (`PM_ROLES`) и works.js (`role === 'PM'`
  // как единственное ограничение, остальные роли видят все работы).
  //
  // 15.12.2026: второй список удалён — `SEE_ALL_ROLES` берётся из
  // `mimir-access.js` вместе с `ROLES` (см. выше по функции). Две копии
  // уже разошлись с `mimir-data.js` по составу.
  const guard = fastify.requireRoles ? fastify.requireRoles(ROLES) : [];

  /** Текущий дежурный РП? Права на тендерные чаты зависят от этого. */
  async function isOnDuty(userId) {
    try {
      const helpers = require('../services/tender-registry-helpers');
      const duty = await helpers.getCurrentDuty(db);
      return !!(duty && Number(duty.pm_user_id) === Number(userId));
    } catch (_) { return false; }
  }

  function refFrom(q) {
    return {
      tender_id: q.tender_id ? Number(q.tender_id) : null,
      pre_tender_id: q.pre_tender_id ? Number(q.pre_tender_id) : null,
      // ── Работа как вход (А4, 18.11.2026) ───────────────────────────────
      // Чат может открыться из карточки работы: тогда ни тендера, ни заявки
      // в запросе нет. Без `work_id` такой чат считался бы личным — без
      // контекста и без проверки прав.
      work_id: q.work_id ? Number(q.work_id) : null
    };
  }

  /**
   * Развернуть ссылку до всей цепочки заявка → тендер → работа (А4).
   *
   * Зачем в роуте, а не только в `loadContext`: беседа ищется и создаётся ДО
   * контекста, и ключ беседы — корень цепочки. Плюс проверка прав должна
   * идти по тому же объекту, что уйдёт в инструменты.
   *
   * Ошибка резолва не валит запрос: возвращаем ссылку как пришла — чат должен
   * открыться даже на контуре без `source_pre_tender_id`.
   *
   * @returns {Promise<object>} {ok, root, root_kind, root_id, tender_id, pre_tender_id, work_id, session_uid}
   */
  async function resolveChain(ref) {
    try {
      const ch = await mimirChat.resolveRoot(db, ref || {});
      if (ch && ch.ok !== false) return ch;
    } catch (_) { /* нормализация необязательна */ }
    const t = Number(ref && ref.tender_id) || null;
    const p = Number(ref && ref.pre_tender_id) || null;
    const w = Number(ref && ref.work_id) || null;
    return {
      ok: true,
      root: p ? `pre_tender-${p}` : (t ? `tender-${t}` : (w ? `work-${w}` : null)),
      root_kind: p ? 'pre_tender' : (t ? 'tender' : (w ? 'work' : 'none')),
      root_id: p || t || w || null,
      tender_id: t,
      pre_tender_id: p,
      work_id: w,
      session_uid: null
    };
  }

  /**
   * Есть ли у пользователя доступ к объекту (тендер/заявка)?
   *
   * ── Зачем (F-6, 18.11.2026) ─────────────────────────────────────────────
   * Список чатов `/chats` фильтровал объекты по правам, но `/message`,
   * `/history` и `/search` — нет. Любой PM/TO/DIRECTOR мог подставить чужой
   * `tender_id` и вытащить через инструменты документы, смету и табель
   * чужого тендера. Теперь одна функция отвечает за права везде, чтобы
   * правила не разъезжались между эндпоинтами.
   *
   * Правила — те же, что в `/chats`:
   *   • ADMIN и роли SEE_ALL (ТО, руководство, бухгалтерия) — всё;
   *   • дежурный РП — все рабочие тендеры;
   *   • остальные — только свои тендеры: расчётчик, автор, участник
   *     согласования;
   *   • заявка — владелец карточки канбана либо роль SEE_ALL.
   *
   * @returns {{ok:true}|{ok:false, code:number, error:string}}
   */
  async function assertTenderAccess(user, ref) {
    const r = ref || {};
    const tenderId = Number(r.tender_id) || 0;
    const preId = Number(r.pre_tender_id) || 0;
    const workId = Number(r.work_id) || 0;
    // Ни тендера, ни заявки, ни работы — это личный чат: проверять нечего,
    // доступ ограничивает владелец беседы.
    if (!tenderId && !preId && !workId) return { ok: true };

    const userId = Number(user && user.id) || 0;
    const role = String((user && user.role) || '').toUpperCase();
    // Полный доступ по роли (a6-roles): ТО и руководство ведут все просчёты,
    // поэтому им не нужны ни владение, ни дежурство. Стоит ПЕРЕД проверкой
    // владельца — иначе ответ зависел бы от того, есть ли у тендера
    // calculator_user_id.
    if (seesAll(role)) return { ok: true };
    if (!userId) return { ok: false, code: 403, error: 'нет доступа к этому тендеру' };

    try {
      if (tenderId) {
        // Удалённый тендер не показываем даже своим: работа по нему закрыта.
        const t = (await db.query(
          `SELECT id, calculator_user_id, created_by
             FROM tenders
            WHERE id = $1 AND deleted_at IS NULL
            LIMIT 1`, [tenderId]
        )).rows[0];
        if (!t) return { ok: false, code: 404, error: 'тендер не найден' };
        if (Number(t.calculator_user_id) === userId) return { ok: true };
        if (Number(t.created_by) === userId) return { ok: true };
        // Просчётов по тендеру может быть несколько (пересдачи), поэтому
        // проверяем EXISTS, а не строку из JOIN: с `LIMIT 1` по соединению
        // можно было взять «чужой» просчёт и выдать ложный 403 своему РП.
        const rev = (await db.query(
          `SELECT 1 FROM tender_rp_reviews
            WHERE tender_id = $1 AND calculator_user_id = $2
            LIMIT 1`, [tenderId, userId]
        )).rows[0];
        if (rev) return { ok: true };
        // Дежурство проверяем последним: это ещё один запрос к настройкам,
        // а для «своего» тендера он не нужен.
        if (await isOnDuty(userId)) return { ok: true };
        const collab = (await db.query(
          `SELECT 1 FROM tender_rp_review_collaborators c
             JOIN tender_rp_reviews rev ON rev.id = c.review_id
            WHERE rev.tender_id = $1 AND c.pm_user_id = $2
              AND c.revoked_at IS NULL
            LIMIT 1`, [tenderId, userId]
        )).rows[0];
        if (collab) return { ok: true };
        return { ok: false, code: 403, error: 'нет доступа к этому тендеру' };
      }

      // Заявка: права — только у владельца карточки. Владельца берём из
      // личного канбана, потому что в `pre_tender_requests` его нет.
      if (preId) {
        const card = (await db.query(
          `SELECT owner_user_id FROM personal_kanban_cards
            WHERE entity_kind = 'pre_tender' AND entity_id = $1
            ORDER BY id DESC LIMIT 1`, [preId]
        )).rows[0];
        if (!card) return { ok: false, code: 403, error: 'нет доступа к этой заявке' };
        if (Number(card.owner_user_id) === userId) return { ok: true };
        // Заявку без карточки в чужом канбане не отдаём никому, кроме ADMIN
        // (уже отсечён выше) — «заявка = личная работа конкретного РП».
        return { ok: false, code: 403, error: 'нет доступа к этой заявке' };
      }

      // ── Работа без тендера и заявки (А4, 18.11.2026) ───────────────────
      // Чат открыли из карточки работы. Правило то же, что в
      // `mimir-agent-tools.assertObjectAccess` и `src/routes/works.js`: PM
      // видит свои работы и работу без `pm_id` (её ещё не закрепили),
      // остальные роли — все. Дежурный РП видит все работы — как тендеры.
      // Сюда доходит только случай `work_id` БЕЗ тендера: если тендер был,
      // доступ уже проверен выше по нему, и вторая проверка лишь сузила бы
      // права (участник согласования тендера не всегда PM работы).
      const w = (await db.query(
        `SELECT id, pm_id FROM works
          WHERE id = $1 AND deleted_at IS NULL LIMIT 1`, [workId]
      )).rows[0];
      if (!w) return { ok: false, code: 404, error: 'работа не найдена' };
      if (role === 'PM' && w.pm_id && Number(w.pm_id) !== userId) {
        // Дежурный РП работает со всеми работами — как и со всеми тендерами.
        if (await isOnDuty(userId)) return { ok: true };
        return { ok: false, code: 403, error: 'нет доступа к этой работе' };
      }
      return { ok: true };
    } catch (e) {
      // Ошибка проверки — закрываем доступ, а не открываем: иначе сбой БД
      // превратился бы в дыру.
      return {
        ok: false,
        code: 500,
        error: 'не удалось проверить доступ: ' + (e && e.message ? e.message : 'ошибка БД')
      };
    }
  }

  /**
   * Список чатов пользователя — по ОБЪЕКТАМ, а не только по беседам.
   *
   * ── Зачем переписано (17.11.2026) ────────────────────────────────────────
   * Раньше список строился из `mimir_conversations`: беседа появляется лишь
   * после первого сообщения, поэтому у РП было 2 чата на 51 доступный объект
   * (30 рабочих тендеров + 21 заявка). Выглядело так, будто Мимир «не видит»
   * тендеры. Теперь в списке все доступные объекты, а беседа создаётся при
   * первом сообщении (это уже работает в POST /message).
   *
   * Права:
   *   • тендер — роли SEE_ALL (ТО, руководство, бухгалтерия) видят ВСЕ
   *     рабочие; дежурный РП — все рабочие; остальные — свои (расчётчик,
   *     автор, участник согласования);
   *   • заявка канбана — владелец карточки либо роль SEE_ALL;
   *   • личный чат — только создатель.
   *
   * Поиск `?q=` — по названию, номеру, заказчику и тексту сообщений.
   * Пагинация: `?limit=` (по умолчанию 50, максимум 500) и `?offset=`.
   */
  fastify.get('/chats', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const userId = Number(request.user.id);
    const q = String(request.query.q || '').trim();
    const qLike = q ? '%' + q + '%' : null;
    const limit = Math.min(500, Math.max(10, Number(request.query.limit) || 50));
    const offset = Math.max(0, Number(request.query.offset) || 0);
    try {
      const onDuty = await isOnDuty(userId);
      // ── Полный доступ по роли (a6-roles, 18.11.2026) ──────────────────────
      // ТО/руководство/бухгалтерия видят ВСЕ объекты, а не только свои или
      // дежурные. Флаг уходит в SQL как `$1::boolean`, поэтому «видеть всё» —
      // это одно условие в запросе, а не отдельная ветка выборки.
      const seeAll = seesAll(request.user && request.user.role);
      const fullAccess = seeAll || onDuty;

      // ── 1. Беседы пользователя ──────────────────────────────────────────
      const convs = (await db.query(
        `SELECT id, user_id, title, message_count, last_message_at, last_message_preview, metadata
           FROM mimir_conversations
          WHERE user_id = $1 AND COALESCE(is_archived,false) = false
          ORDER BY COALESCE(last_message_at, updated_at, created_at) DESC
          LIMIT 500`, [userId]
      )).rows || [];

      // Индекс бесед по КОРНЮ цепочки (А4, 18.11.2026).
      //
      // Раньше здесь было два индекса — «по тендеру» и «по заявке», и беседа
      // с цепочкой попадала в оба. Теперь беседа одна, и искать её надо по
      // корню (заявка главнее тендера). Связи заявка↔тендер читаем из базы;
      // на контуре без V235 запрос упадёт и карта останется пустой — список
      // тогда работает по прямым полям metadata, как раньше.
      const preToTender = new Map();
      try {
        const links = (await db.query(
          `SELECT id, source_pre_tender_id FROM tenders
            WHERE source_pre_tender_id IS NOT NULL`
        )).rows || [];
        for (const l of links) preToTender.set(Number(l.source_pre_tender_id), Number(l.id));
      } catch (_) { /* колонки нет — работаем без связей */ }
      try {
        const links = (await db.query(
          `SELECT id, created_tender_id FROM pre_tender_requests
            WHERE created_tender_id IS NOT NULL`
        )).rows || [];
        for (const l of links) preToTender.set(Number(l.id), Number(l.created_tender_id));
      } catch (_) { /* нет колонки — то же самое */ }

      /** Корень беседы/объекта по metadata: `pre:<id>` главнее `tender:<id>`. */
      const rootKeyOf = (tenderId, preTenderId) => {
        const pid = Number(preTenderId) || 0;
        const tid = Number(tenderId) || 0;
        if (pid) return 'pre:' + pid;
        if (tid) {
          // У тендера может быть заявка-источник, которая в metadata не
          // попала (старые беседы писали только tender_id). Поднимаемся к
          // корню, чтобы такая беседа нашлась и из карточки заявки.
          for (const [pre, t] of preToTender) {
            if (t === tid) return 'pre:' + pre;
          }
          return 'tender:' + tid;
        }
        return null;
      };

      const convByRoot = new Map();
      for (const c of convs) {
        const md = (c.metadata && typeof c.metadata === 'object') ? c.metadata : {};
        const key = rootKeyOf(md.tender_id, md.pre_tender_id);
        if (!key) continue;
        const prev = convByRoot.get(key);
        // Несколько бесед на один корень — наследие до этой правки (на проде
        // 1215 и 1216). В списке показываем ту, где есть переписка; при
        // равенстве — более свежую.
        if (!prev
          || (Number(c.message_count) || 0) > (Number(prev.message_count) || 0)
          || ((Number(c.message_count) || 0) === (Number(prev.message_count) || 0)
              && Number(c.id) > Number(prev.id))) {
          convByRoot.set(key, c);
        }
      }

      // ── 2. Рабочие тендеры ──────────────────────────────────────────────
      // «Рабочие» — не терминальные: по отменённым и проигранным работать
      // нечего, они только засоряют список. Правило то же, что в pm-duty.js
      // (`TERMINAL_REGISTRY_STATUSES`), поэтому вкладки РП и список чатов
      // показывают одинаковый набор.
      const tenderRows = (await db.query(
        `SELECT t.id, t.tender_number, t.tender_title, t.customer_name,
                t.registry_status, t.deadline, t.updated_at,
                rev.calculator_user_id
           FROM tenders t
           LEFT JOIN tender_rp_reviews rev ON rev.tender_id = t.id
          WHERE t.deleted_at IS NULL
            AND COALESCE(t.registry_status,'рассмотрение')
                NOT IN ('отмена','проиграли','подались','выиграли')
            AND COALESCE(t.source,'') <> 'phone_call'
            AND ($1::boolean = true
                 OR t.calculator_user_id = $2
                 OR t.created_by = $2
                 OR rev.calculator_user_id = $2
                 OR EXISTS (SELECT 1 FROM tender_rp_review_collaborators c
                             WHERE c.review_id = rev.id AND c.pm_user_id = $2
                               AND c.revoked_at IS NULL))
          ORDER BY COALESCE(t.deadline, t.updated_at) DESC NULLS LAST, t.id DESC
          LIMIT 600`, [fullAccess, userId]
      )).rows || [];

      // ── 3. Заявки канбана ───────────────────────────────────────────────
      // Заявку владеет РП (карточка в личном канбане), но по плану a6-roles
      // ТО видит ВСЕ заявки — как и тендеры. Остальные роли по-прежнему видят
      // только свои карточки: дежурство здесь НЕ расширяет права, иначе
      // дежурный видел бы в списке чужие заявки, а при открытии получал 403
      // (проверка `assertTenderAccess` заявку по дежурству не отдаёт).
      //
      // ── ДЕФЕКТ 03.12.2026: необязательный блок валил весь список ──────
      // Канбан — дополнительный источник, а не основной. На контуре без
      // `personal_kanban_cards` (локальная база, частичная миграция) запрос
      // падал, исключение уходило в общий catch — и `/chats` отвечал 500.
      // Мобильный Мимир показывал `server_error` и не открывался вовсе,
      // хотя тендеры и личные чаты читались нормально. Теперь недостающая
      // таблица = пустой список заявок, а не мёртвый раздел.
      let reqRows = [];
      try {
        reqRows = (await db.query(
          `SELECT p.id, p.work_title, p.work_description, p.customer_name,
                  p.status, p.created_at, k.owner_user_id, k.id AS card_id
             FROM pre_tender_requests p
             JOIN personal_kanban_cards k
               ON k.entity_kind = 'pre_tender' AND k.entity_id = p.id
            WHERE ($2::boolean = true OR k.owner_user_id = $1)
            ORDER BY p.id DESC
            LIMIT 300`, [userId, seeAll]
        )).rows || [];
      } catch (e) {
        // 42P01 — нет таблицы, 42703 — нет колонки: это дрейф схемы контура,
        // а не повод не открыть чат. Логируем и продолжаем без канбана.
        if (String(e.code || '') === '42P01' || String(e.code || '') === '42703') {
          request.log.warn({ err: e.message },
            '[mimir-chat] chats: канбан недоступен, список без заявок');
        } else {
          throw e;
        }
      }

      // ── Сборка ──────────────────────────────────────────────────────────
      const items = [];
      const seenTender = new Set();
      const seenRequest = new Set();

      /** Заявка-источник тендера (если связь есть) — обратная карта. */
      const tenderToPre = new Map();
      for (const [pre, tid] of preToTender) {
        if (!tenderToPre.has(tid)) tenderToPre.set(tid, pre);
      }

      const matches = (hay) => !qLike || hay.toLowerCase().indexOf(q.toLowerCase()) !== -1;

      // ── Один объект = одна строка в списке (А4, 18.11.2026) ────────────
      // Если тендер создан из заявки, которая есть в канбане этого РП, то
      // это ОДИН объект: строка тендера и строка заявки вели бы к одной
      // беседе, и РП видел бы два «чата» про одно и то же. Показываем
      // корень — заявку, она первый узел цепочки.
      //
      // Порядок важен: сначала заявки, потом тендеры. Иначе при поиске (`q`)
      // строка заявки могла не пройти фильтр, а строка тендера уже была бы
      // скрыта — и объект исчез бы из выдачи целиком.

      // Тендеры, которые уже показаны строкой своей заявки.
      const tenderShownByRequest = new Set();

      for (const p of reqRows) {
        if (seenRequest.has(p.id)) continue;
        seenRequest.add(p.id);
        const chainTender = preToTender.get(Number(p.id)) || null;
        if (chainTender) tenderShownByRequest.add(chainTender);
        const conv = (convByRoot.get(rootKeyOf(chainTender, p.id)) || null);
        const chat = (conv && Number(conv.message_count) > 0) ? conv : null;
        const title = 'Заявка ' + p.id + ' — '
          + String(p.work_title || p.work_description || '').slice(0, 60);
        const subtitle = String(p.customer_name || '') + (p.status ? ' · ' + p.status : '');
        if (!matches(title + ' ' + subtitle + ' ' + (chat ? chat.last_message_preview || '' : ''))) continue;
        items.push({
          key: 'request:' + p.id,
          conversation_id: chat ? chat.id : null,
          kind: 'request',
          title,
          subtitle,
          // Ссылка — ВСЯ цепочка: по ней откроется тот же чат, что и из
          // карточки тендера.
          ref: { tender_id: chainTender, pre_tender_id: p.id, work_id: null },
          chain_root: rootKeyOf(chainTender, p.id),
          has_chat: !!chat,
          message_count: chat ? Number(chat.message_count) || 0 : 0,
          last_message_at: chat ? chat.last_message_at : null,
          preview: chat ? (chat.last_message_preview || '') : '',
          activity_at: chat ? chat.last_message_at : (p.created_at || null)
        });
      }

      for (const t of tenderRows) {
        if (seenTender.has(t.id)) continue;
        seenTender.add(t.id);
        // Цепочку уже показала строка заявки — вторую не создаём.
        if (tenderShownByRequest.has(Number(t.id))) continue;
        // Беседа — по КОРНЮ цепочки (А4): у тендера, созданного из заявки,
        // чат тот же, что в карточке заявки.
        const chainPre = tenderToPre.get(Number(t.id)) || null;
        const conv = (convByRoot.get(rootKeyOf(t.id, chainPre)) || null);
        // Беседа с нулём сообщений — не переписка. Такие появляются, если
        // РП открыл чат, но ничего не отправил; в группу «с перепиской»
        // они попадать не должны.
        const chat = (conv && Number(conv.message_count) > 0) ? conv : null;
        const title = 'Тендер ' + (t.tender_number || t.id) + ' — '
          + String(t.tender_title || '').slice(0, 70);
        const subtitle = String(t.customer_name || '')
          + (t.registry_status ? ' · ' + t.registry_status : '');
        if (!matches(title + ' ' + subtitle + ' ' + (chat ? chat.last_message_preview || '' : ''))) continue;
        items.push({
          key: 'tender:' + t.id,
          conversation_id: chat ? chat.id : null,
          kind: 'tender',
          title,
          subtitle,
          // Ссылка — ВСЯ цепочка: по ней роут откроет тот же чат, что и из
          // карточки заявки, и модель увидит оба узла.
          ref: { tender_id: t.id, pre_tender_id: chainPre, work_id: null },
          chain_root: rootKeyOf(t.id, chainPre),
          has_chat: !!chat,
          message_count: chat ? Number(chat.message_count) || 0 : 0,
          last_message_at: chat ? chat.last_message_at : null,
          preview: chat ? (chat.last_message_preview || '') : '',
          // Сортировочная дата для объектов без переписки: свежие сверху.
          activity_at: chat ? chat.last_message_at : (t.deadline || t.updated_at || null)
        });
      }

      // ── Чаты по работе без тендера и заявки (А4) ───────────────────────
      // Такие объекты не попадают ни в список тендеров, ни в список заявок,
      // поэтому беседу показываем из самой `mimir_conversations`. Иначе чат,
      // открытый из карточки работы, был бы в базе, но недоступен из списка.
      for (const c of convs) {
        const md = (c.metadata && typeof c.metadata === 'object') ? c.metadata : {};
        const wk = Number(md.work_id) || 0;
        if (!wk || Number(md.tender_id) || Number(md.pre_tender_id)) continue;
        const msgCount = Number(c.message_count) || 0;
        if (msgCount <= 0) continue;
        const title = String(c.title || '').trim() || ('Работа ' + wk);
        const preview = c.last_message_preview || '';
        if (!matches(title + ' ' + preview)) continue;
        items.push({
          key: 'work:' + wk,
          conversation_id: c.id,
          kind: 'work',
          title,
          subtitle: 'Работа · личный объект',
          ref: { tender_id: null, pre_tender_id: null, work_id: wk },
          chain_root: 'work:' + wk,
          has_chat: true,
          message_count: msgCount,
          last_message_at: c.last_message_at,
          preview,
          activity_at: c.last_message_at
        });
      }

      // Личные чаты — только те, что без привязки к объекту.
      for (const c of convs) {
        const md = (c.metadata && typeof c.metadata === 'object') ? c.metadata : {};
        if (Number(md.tender_id) || Number(md.pre_tender_id) || Number(md.work_id)) continue;
        // ── Пустой личный чат — не «переписка» (дефект 17.11.2026) ───────
        // Раньше `has_chat` ставился `true` для любой беседы, и пустые
        // «Новый диалог» с нулём сообщений попадали в группу «с перепиской».
        // РП видел 7 «чатов», хотя переписывался в 5. Считаем по реальному
        // числу сообщений, а пустые не показываем: это след нажатия
        // «Новый чат», а не разговор.
        const msgCount = Number(c.message_count) || 0;
        if (msgCount <= 0) continue;
        const title = String(c.title || '').trim() || 'Личный чат';
        const preview = c.last_message_preview || '';
        if (!matches(title + ' ' + preview)) continue;
        items.push({
          key: 'personal:' + c.id,
          conversation_id: c.id,
          kind: 'personal',
          title,
          subtitle: 'Личный чат',
          ref: { tender_id: null, pre_tender_id: null },
          has_chat: true,
          message_count: msgCount,
          last_message_at: c.last_message_at,
          preview,
          activity_at: c.last_message_at
        });
      }

      // Порядок: сначала с перепиской (по времени сообщения), затем объекты
      // без переписки по дате активности. Внутри группы — свежие сверху.
      const ts = (v) => { const d = v ? new Date(v).getTime() : 0; return isNaN(d) ? 0 : d; };
      items.sort((a, b) => {
        if (a.has_chat !== b.has_chat) return a.has_chat ? -1 : 1;
        return ts(b.activity_at) - ts(a.activity_at);
      });

      // Страница для выдачи. Объявляется ДО подсчёта непрочитанного: он
      // считается только по беседам этой страницы (одним запросом, а не 50).
      const page = items.slice(offset, offset + limit);

      // ── Кружки непрочитанного (требование РП 18.11.2026) ──────────────
      // Считаем ОДНИМ запросом на все беседы страницы, а не по одной:
      // иначе на 50 чатах это 50 запросов и заметная задержка списка.
      //
      // Три условия, каждое важно:
      //   • `role = 'assistant'` — непрочитанным бывает ОТВЕТ, не вопрос РП;
      //   • `id > last_read_message_id` — читали до этого места;
      //   • `length(trim(content)) > 0` — пустая заглушка на время стрима
      //     НЕ считается: иначе кружок горит ДО ответа (дефект, который
      //     поймали бы на первом же прогоне).
      const convIds = page.map((x) => Number(x.conversation_id)).filter((n) => n > 0);
      if (convIds.length) {
        try {
          const un = await db.query(
            `SELECT m.conversation_id, count(*)::int AS unread
               FROM mimir_messages m
               LEFT JOIN mimir_chat_reads r
                 ON r.conversation_id = m.conversation_id AND r.user_id = $1
              WHERE m.conversation_id = ANY($2::int[])
                AND m.role = 'assistant'
                AND m.id > COALESCE(r.last_read_message_id, 0)
                AND length(trim(m.content)) > 0
                AND m.created_at > NOW() - INTERVAL '30 days'
              GROUP BY m.conversation_id`,
            [userId, convIds]
          );
          const byConv = new Map();
          for (const row of un.rows) byConv.set(Number(row.conversation_id), Number(row.unread) || 0);
          for (const it of page) {
            it.unread = byConv.get(Number(it.conversation_id)) || 0;
          }
        } catch (e) {
          // Нет таблицы (миграция не накатана) — кружки просто не покажем.
          request.log.warn({ err: e.message }, '[mimir-chat] unread');
          for (const it of page) if (it.unread == null) it.unread = 0;
        }
      }

      const total = items.length;

      return { ok: true, items: page, total, offset, limit, on_duty: onDuty, see_all: seeAll };
    } catch (e) {
      request.log.error({ err: e }, '[mimir-chat] chats');
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  /** История одного чата: до 200 сообщений. */
  fastify.get('/history', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const userId = Number(request.user.id);
    const convId = Number(request.query.conversation_id);
    if (!convId) return reply.code(400).send({ ok: false, error: 'нужен conversation_id' });
    try {
      const conv = (await db.query(
        `SELECT id, user_id, title, metadata FROM mimir_conversations WHERE id = $1`, [convId]
      )).rows[0];
      if (!conv) return reply.code(404).send({ ok: false, error: 'чат не найден' });
      // ── Проверка прав (F-6, 18.11.2026) ────────────────────────────────
      // Раньше здесь стояло «владелец либо ADMIN», и этого не хватало в двух
      // направлениях: коллега по тендеру не мог открыть общий разбор, а
      // любой ADMIN-пользователь... проходил, что верно. Теперь правила те
      // же, что в `/chats`: тендерный/заявочный чат — по правам на объект,
      // личный — только владелец. Владелец проходит всегда: это его чат.
      if (Number(conv.user_id) !== userId) {
        const md = (conv.metadata && typeof conv.metadata === 'object') ? conv.metadata : {};
        const hasRef = Number(md.tender_id) || Number(md.pre_tender_id) || Number(md.work_id);
        // Личный чат чужому не отдаём: там нет объекта, по которому можно
        // сверить права, а переписка — личная.
        if (!hasRef) {
          return reply.code(403).send({ ok: false, error: 'нет доступа к этому чату' });
        }
        // Права — по ВСЕЙ цепочке из metadata, а не только по тендеру: у
        // беседы, созданной из работы (А4), тентера может не быть вовсе.
        const acc = await assertTenderAccess(request.user, {
          tender_id: Number(md.tender_id) || null,
          pre_tender_id: Number(md.pre_tender_id) || null,
          work_id: Number(md.work_id) || null
        });
        if (!acc.ok) return reply.code(acc.code || 403).send({ ok: false, error: acc.error });
      }
      // ── Инкрементальная выдача и признак идущего прогона (18.11.2026) ──
      // `after_id` нужен поллингу: после возврата в чат фронт подписывается
      // на новые сообщения и не тянет всю переписку заново.
      //
      // `in_progress` — ключ к «ответ не теряется, если чат закрыли»:
      // прогон модели продолжается на сервере даже без клиента (см. разбор
      // `clientGone` выше), и фронт должен знать, что ответ ещё будет.
      const afterId = Number(request.query.after_id) || 0;
      const rawMsgs = (await db.query(
        `SELECT id, role, content, created_at, metadata
           FROM mimir_messages
          WHERE conversation_id = $1 AND id > $2
          ORDER BY id ASC LIMIT 200`, [convId, afterId]
      )).rows || [];

      // ── Голосовой разговор: переписку НЕ выводим, превью — да ───────────
      // Требование заказчика (06.12.2026): «всю переписку и разговор не нужно
      // выводить, а только выводы, отчёты и файлы». Мимир Live пишет реплики
      // с metadata.voice=true, и они служат контекстом для мозга, но в ленте
      // чата им не место. Показанное на экране (metadata.voice_preview) —
      // наоборот, единственное, что должно остаться.
      const msgs = rawMsgs.filter((m) => {
        const md = m.metadata || {};
        if (!md.voice) return true;
        return md.voice_preview === true || Array.isArray(md.blocks);
      });

      // ── Пустые ответы в ленту не отдаём (15.12.2026) ─────────────────
      // Placeholder создаётся на старте хода. Если прогон умер, строка
      // осталась пустой — РП видел пустой пузырь и не понимал, был ли ответ.
      // Найдено 11 бесед. Пустую строку без метаданных не показываем совсем:
      // честный текст ставит `resumeStaleRuns`, а «ничего» читается лучше,
      // чем «пустой ответ Мимира».
      const visible = msgs.filter((m) => {
        if (String(m.role) !== 'assistant') return true;
        if (String(m.content || '').trim()) return true;
        const md = m.metadata || {};
        return (Array.isArray(md.files) && md.files.length)
          || (Array.isArray(md.blocks) && md.blocks.length)
          || (Array.isArray(md.steps) && md.steps.length);
      });

      // ── Актуальная строка ответа (tail) ──────────────────────────────
      // Ответ дописывается в уже существующую строку с id ≤ after_id,
      // поэтому `id > after_id` его НЕ вернёт: поллинг после возврата в чат
      // показывал пустоту (реальная жалоба Руслана). Отдаём её отдельно,
      // клиент обновит по id.
      let tail = null;
      if (afterId > 0) {
        try {
          const tr = await db.query(
            `SELECT id, role, content, created_at, metadata
               FROM mimir_messages
              WHERE conversation_id = $1 AND role = 'assistant'
              ORDER BY id DESC LIMIT 1`, [convId]
          );
          const row = tr.rows[0];
          if (row && Number(row.id) <= afterId) {
            const md = row.metadata || {};
            const hasAny = String(row.content || '').trim()
              || (Array.isArray(md.files) && md.files.length)
              || (Array.isArray(md.blocks) && md.blocks.length)
              || (Array.isArray(md.steps) && md.steps.length);
            if (hasAny) {
              tail = {
                id: Number(row.id),
                role: 'assistant',
                content: row.content || '',
                created_at: row.created_at,
                metadata: md
              };
            }
          }
        } catch (_) { /* tail необязателен */ }
      }

      let inProgress = false;
      let runStep = null;
      let runId = null;
      let runStartedAt = null;
      // `awaiting_user` тоже считается занятостью: Мимир задал вопрос и ждёт
      // ответа РП. Раньше этот статус сюда не входил, и клиент считал чат
      // свободным, хотя ход не завершён.
      try {
        const r = await db.query(
          `SELECT id, status, step, started_at FROM mimir_chat_runs
            WHERE conversation_id = $1
              AND status IN ('running','awaiting_confirm','awaiting_user')
              AND updated_at > NOW() - INTERVAL '60 minutes'
            ORDER BY id DESC LIMIT 1`, [convId]
        );
        if (r.rows[0]) {
          // ── Только живые прогоны (16.12.2026) ──────────────────────────
          // Запись в таблице может остаться `running` после рестарта: прогон
          // 439 (беседа 1278) провисел так 27 минут, и клиент показывал
          // «Мимир отвечает · шаг 3…» без мыслей. Живость — это захват
          // беседы в ЭТОМ процессе: лок снимается в finally и теряется при
          // рестарте. `awaiting_confirm` тоже требует лок (карта
          // подтверждений в памяти).
          const status = String(r.rows[0].status) || '';
          const held = RUNNING_CONVERSATIONS.has(convId);
          let alive = false;
          if (held) {
            const lock = RUNNING_CONVERSATIONS.get(convId) || {};
            alive = lock.runId == null || Number(lock.runId) === Number(r.rows[0].id);
          } else if (status === 'awaiting_confirm') {
            // Подтверждение живёт в памяти процесса; без лока оно протухло.
            alive = false;
          }
          if (alive) {
            inProgress = true;
            runStep = r.rows[0].step != null ? Number(r.rows[0].step) : null;
            runId = Number(r.rows[0].id) || null;
            runStartedAt = r.rows[0].started_at || null;
            // awaiting_user — Мимир ответил и ждёт РП, а не «печатает».
            if (status === 'awaiting_user') {
              inProgress = false;
            }
          }
        }
      } catch (_) { /* нет журнала прогонов — признак просто не отдаём */ }

      return {
        ok: true,
        conversation: { id: conv.id, title: conv.title, metadata: conv.metadata || {} },
        messages: visible,
        // Фронт по этому флагу включает мягкий поллинг вместо «ответа нет»
        // и блокирует отправку: сервер — единственный источник истины о
        // занятости беседы (15.12.2026, два прогона в беседе 1272).
        in_progress: inProgress,
        run_step: runStep,
        run_id: runId,
        run_started_at: runStartedAt,
        // Актуальная строка ответа, если она старше after_id.
        tail,
        after_id: afterId || null
      };
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  /** Поиск фрагментов по документам тендера/заявки (уровень 2). */
  fastify.get('/search', { preHandler: guard }, async (request, reply) => {
    const ref = refFrom(request.query);
    const q = String(request.query.q || '').trim();
    if (!ref.tender_id && !ref.pre_tender_id && !ref.work_id) {
      return reply.code(400).send({ ok: false, error: 'нужен tender_id, pre_tender_id или work_id' });
    }
    if (q.length < 2) return reply.code(400).send({ ok: false, error: 'слишком короткий запрос' });
    // ── Права на объект (F-6, 18.11.2026) ──────────────────────────────────
    // guard проверяет только РОЛЬ, а не принадлежность объекта: без этой
    // проверки поиск по чужому тендеру отдавал фрагменты его ТЗ.
    const acc = await assertTenderAccess(request.user, ref);
    if (!acc.ok) return reply.code(acc.code || 403).send({ ok: false, error: acc.error });
    try {
      const snippets = await mimirChat.buildSearchSnippets(db, ref, q, 5);
      return { ok: true, query: q, snippets };
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  /**
   * POST /read — отметить чат прочитанным до сообщения N.
   *
   * Тело: { conversation_id, last_message_id? }
   *
   * Без `last_message_id` берём последнее сообщение беседы: РП открыл чат,
   * значит прочитал всё, что в нём было на этот момент. С идентификатором —
   * «дочитал досюда» (поллинг догнал ответ и отмечает ровно его).
   *
   * Upsert, а не UPDATE: первая отметка создаёт строку.
   */
  fastify.post('/read', { preHandler: guard }, async (request, reply) => {
    const b = request.body || {};
    const convId = Number(b.conversation_id);
    if (!convId) return reply.code(400).send({ ok: false, error: 'нужен conversation_id' });
    const userId = Number(request.user.id) || 0;
    if (!userId) return reply.code(401).send({ ok: false, error: 'нет пользователя' });

    // Права: беседа должна быть доступна (та же проверка, что в /history).
    try {
      const conv = (await db.query(
        'SELECT id, user_id, metadata FROM mimir_conversations WHERE id = $1', [convId]
      )).rows[0];
      if (!conv) return reply.code(404).send({ ok: false, error: 'чат не найден' });
      if (Number(conv.user_id) !== userId) {
        const md = (conv.metadata && typeof conv.metadata === 'object') ? conv.metadata : {};
        const hasRef = Number(md.tender_id) || Number(md.pre_tender_id) || Number(md.work_id);
        if (!hasRef) return reply.code(403).send({ ok: false, error: 'нет доступа к этому чату' });
        const acc = await assertTenderAccess(request.user, {
          tender_id: Number(md.tender_id) || null,
          pre_tender_id: Number(md.pre_tender_id) || null,
          work_id: Number(md.work_id) || null
        });
        if (!acc.ok) return reply.code(acc.code || 403).send({ ok: false, error: acc.error });
      }
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message });
    }

    let lastId = Number(b.last_message_id) || 0;
    if (!(lastId > 0)) {
      // Не передан — берём последнее сообщение беседы.
      try {
        const r = await db.query(
          'SELECT COALESCE(MAX(id), 0) AS id FROM mimir_messages WHERE conversation_id = $1',
          [convId]
        );
        lastId = Number(r.rows[0] && r.rows[0].id) || 0;
      } catch (_) { lastId = 0; }
    }

    try {
      // GREATEST: отметка не откатывается назад, если поллинг пришёл с
      // меньшим id (устаревший ответ на медленной сети).
      await db.query(
        `INSERT INTO mimir_chat_reads (user_id, conversation_id, last_read_message_id, last_read_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (user_id, conversation_id) DO UPDATE
            SET last_read_message_id = GREATEST(mimir_chat_reads.last_read_message_id, EXCLUDED.last_read_message_id),
                last_read_at = NOW()`,
        [userId, convId, lastId]
      );
    } catch (e) {
      // Нет таблицы (V502 не накатана) — не ломаем интерфейс.
      request.log.warn({ err: e.message }, '[mimir-chat] read');
      return { ok: false, error: 'отметки прочтения недоступны', code: 'NO_TABLE' };
    }
    return { ok: true, conversation_id: convId, last_read_message_id: lastId };
  });

  /** Загрузить файл в чат: извлечь текст, вернуть результат. */
  /**
   * Загрузка файлов в чат: до 50 файлов, до 100 МБ суммарно (как у DeepSeek).
   *
   * ── Что было ─────────────────────────────────────────────────────────────
   * `request.file()` читает РОВНО ОДИН файл, а фронт держал один `S.attached`.
   * РП не мог приложить два документа к одному сообщению — приходилось слать
   * по одному, теряя контекст «вот ТЗ, вот ведомость».
   *
   * ── Что стало ────────────────────────────────────────────────────────────
   * `request.files()` — поток всех частей. Лимиты проверяются ДВАЖДЫ: на
   * каждый файл и на сумму. Иначе 50 файлов по 60 МБ = 3 ГБ в памяти.
   *
   * Частичный успех — не ошибка: если из десяти файлов один битый, отдаём
   * девять и причину по десятому. Отказ целиком заставлял бы РП угадывать,
   * какой файл виноват.
   */
  fastify.post('/upload', { preHandler: guard }, async (request, reply) => {
    const MAX_FILES = 50;
    const MAX_TOTAL = 100 * 1024 * 1024;  // 100 МБ суммарно
    const MAX_ONE = 60 * 1024 * 1024;     // 60 МБ на файл

    try {
      const svc = require('../services/attachment-text');
      const chatFiles = require('../services/mimir-chat-files');
      const os = require('os');
      const path = require('path');
      const fs = require('fs');

      const accepted = [];
      const rejected = [];
      let totalBytes = 0;
      let count = 0;

      // Куда привязывать файлы: каталог беседы. Без conversation_id (старый
      // кэш фронта) сохраняем на диск, но в каталог не пишем — привязывать
      // не к чему.
      const uploadConvId = Number((request.body && request.body.conversation_id))
        || Number(request.query && request.query.conversation_id)
        || 0;
      const uploadUserId = Number(request.user && request.user.id) || 0;

      // Поток частей: каждый файл пишется во временный и сразу разбирается,
      // поэтому все 50 файлов не висят в памяти одновременно.
      for await (const part of request.files()) {
        count += 1;
        const name = String(part.filename || 'файл');

        // 1. Потолок числа файлов. Дренаж обязателен: не вычитав поток,
        //    получим «зависший» запрос.
        if (count > MAX_FILES) {
          try { await part.toBuffer(); } catch (_) {}
          continue;
        }

        let buf;
        try {
          buf = await part.toBuffer();
        } catch (e) {
          rejected.push({ name, error: 'файл не прочитан: ' + String(e.message || '').slice(0, 120) });
          continue;
        }

        // 2. Пустой файл — не повод валить остальные.
        if (!buf || !buf.length) {
          rejected.push({ name, error: 'пустой файл' });
          continue;
        }

        // 3. Потолок одного файла.
        if (buf.length > MAX_ONE) {
          rejected.push({
            name,
            error: 'файл ' + (buf.length / 1048576).toFixed(1) + ' МБ больше лимита '
              + (MAX_ONE / 1048576) + ' МБ на файл'
          });
          continue;
        }

        // 4. Потолок суммы. Уже принятые файлы остаются: РП получит их и
        //    точную причину, почему остальные не влезли.
        if (totalBytes + buf.length > MAX_TOTAL) {
          rejected.push({
            name,
            error: 'суммарно больше ' + (MAX_TOTAL / 1048576) + ' МБ — '
              + 'уже принято ' + (totalBytes / 1048576).toFixed(1) + ' МБ'
          });
          continue;
        }

        const tmp = path.join(os.tmpdir(),
          'mimir-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
        const ext = path.extname(name).toLowerCase() || '.bin';
        const tmpPath = tmp + ext;
        fs.writeFileSync(tmpPath, buf);
        let res;
        try {
          res = await svc.extractFile(tmpPath, name, part.mimetype);
        } finally {
          try { fs.unlinkSync(tmpPath); } catch (_) {}
        }

        // ── Файл СОХРАНЯЕМ, а не выбрасываем (15.12.2026) ──────────────
        // Раньше tmpPath удалялся, и документ существовал только в браузере
        // РП: закрыл вкладку — перечитывать нечего. Теперь оригинал лёжит в
        // agent_files/{uid}/chat/{conv}/, строка — в mimir_chat_files, и
        // модель может вернуться к файлу в любой момент (source=chat).
        //
        // Дедуп по sha256: повторная загрузка того же паспорта не запускает
        // OCR заново (инцидент 15.12: разбирали дважды, 15 и 18 минут).
        let stored = null;
        try {
          stored = await chatFiles.storeUpload(db, {
            conversationId: uploadConvId,
            userId: uploadUserId,
            name,
            mime: part.mimetype,
            buf,
            text: res && res.ok ? String(res.text || '') : ''
          });
        } catch (e) {
          request.log.warn({ err: e.message, name }, '[mimir-chat] file store');
        }

        if (!res || !res.ok) {
          rejected.push({
            name,
            error: ((res && res.error) || 'не удалось извлечь текст')
              + (stored && stored.abs ? ' (файл сохранён в чате — можно открыть страницами)' : '')
          });
          continue;
        }
        totalBytes += buf.length;
        accepted.push({
          // `ref` — адрес файла для модели: chat:<id каталога> либо пусто,
          // если каталог недоступен (миграция не применена).
          ref: stored && stored.id ? ('chat:' + stored.id) : null,
          file_id: stored && stored.id ? Number(stored.id) : null,
          dedup: !!(stored && stored.dedup),
          name,
          size: buf.length,
          chars: String(res.text || '').length,
          // Полный текст отдаём без обрезки: обрезка — только в промпте,
          // по бюджету токенов (см. п. 1.6 плана). Клиент решает сам, но
          // хранит его уже не он, а сервер.
          text: String(res.text || ''),
          truncated: false
        });
      }

      // Ни одного файла не пришло вовсе — это ошибка клиента.
      if (!count) {
        return reply.code(400).send({ ok: false, error: 'файлы не пришли' });
      }
      // Ни один не принят — объясняем почему (422, как и раньше).
      if (!accepted.length) {
        const first = rejected[0] || {};
        return reply.code(422).send({
          ok: false,
          error: first.error || 'ни один файл не принят',
          rejected,
          code: 'TEXT_NOT_EXTRACTED'
        });
      }

      return {
        ok: true,
        // ── Оба формата в ответе ─────────────────────────────────────────
        // `files[]` — новый контракт (фронт берёт его).
        // Плоские поля первого файла — для старого кэша фронта: он читает
        // `name`/`text`, и без них после выкатки показал бы пустоту.
        files: accepted,
        count: accepted.length,
        rejected,
        total_bytes: totalBytes,
        name: accepted[0].name,
        chars: accepted[0].chars,
        text: accepted[0].text,
        truncated: accepted[0].truncated
      };
    } catch (e) {
      request.log.warn({ err: e.message }, '[mimir-chat] upload');
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  /** Контекст: что видит чат. Без текстов документов — только карта. */
  // ── Настройка подтверждений Мимира (этап 29, 01.12.2026) ────────────────
  // Личная, по пользователю. Ответ содержит и текущий режим, и объяснение,
  // что именно перестанет спрашиваться — человек должен понимать, что
  // разрешает, а не выбирать из трёх слов.
  // ── Раздача файлов агента (02.12.2026, провал 1) ─────────────────────────
  //
  // ── Зачем ────────────────────────────────────────────────────────────────
  // Заказчик: «сюда его пришли в чат» — а Мимир отвечал, что файл лежит в
  // рабочей папке, и предлагал приложить к карточке. Причина: `agent_files/`
  // лежит ВНЕ `public/` и вне `/uploads/`, поэтому у файла не было URL, и
  // показать его в ленте было нечем.
  //
  // ── Почему отдельный роут, а не статика ──────────────────────────────────
  // Статика отдаёт по расширению и без проверки владельца. Здесь файл
  // отдаётся ТОЛЬКО своему пользователю: путь собирается из его `uid`, а не
  // из запроса, поэтому чужой файл попросить нечем — `safePath` не пустит
  // ни `..`, ни абсолютный путь.
  //
  // ── Формат ответа ────────────────────────────────────────────────────────
  // `?inline=1` — показать в браузере (PDF, картинки), иначе скачать:
  // Content-Disposition с именем файла. Имя в заголовке кодируется по RFC 5987,
  // иначе кириллица ломается и файл сохраняется как «download».
  fastify.get('/agent-file', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const uid = Number(request.user && request.user.id) || 0;
    if (!uid) return reply.code(401).send({ ok: false, error: 'не определён пользователь' });
    const name = String(request.query.name || request.query.path || '').trim();
    if (!name) return reply.code(400).send({ ok: false, error: 'нужен name — имя файла в рабочей папке' });

    const af = require('../services/agent-files');
    let safe;
    try {
      safe = await af.safePath(uid, name, { mustExist: true });
    } catch (e) {
      return reply.code(400).send({ ok: false, error: 'некорректный путь: ' + String(e.message || '').slice(0, 120) });
    }
    if (!safe || !safe.ok) {
      // Отказ `safePath` — это либо выход за папку, либо секрет. Отдаём 403,
      // а не 404: пусть будет видно, что попытка была, но запрещена.
      return reply.code(/запрещ|секрет|окруж/i.test(String(safe && safe.error)) ? 403 : 404)
        .send({ ok: false, error: (safe && safe.error) || 'файл не найден' });
    }

    const fsx = require('fs');
    const pathx = require('path');
    let buf;
    try {
      buf = await fsx.promises.readFile(safe.abs);
    } catch (e) {
      return reply.code(404).send({ ok: false, error: 'файл не прочитан: ' + String(e.message || '').slice(0, 120) });
    }

    const base = pathx.basename(safe.abs);
    const ext = pathx.extname(base).toLowerCase();
    const MIME = {
      '.pdf': 'application/pdf',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '.csv': 'text/csv; charset=utf-8',
      '.txt': 'text/plain; charset=utf-8',
      '.md': 'text/markdown; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.zip': 'application/zip',
      '.rar': 'application/vnd.rar',
      '.7z': 'application/x-7z-compressed',
      '.rtf': 'application/rtf',
      '.odt': 'application/vnd.oasis.opendocument.text',
      '.ods': 'application/vnd.oasis.opendocument.spreadsheet'
    };
    const mime = MIME[ext] || 'application/octet-stream';
    const inline = String(request.query.inline || '') === '1'
      && /^(application\/pdf|image\/|text\/)/.test(mime);

    // RFC 5987: `filename*=UTF-8''<percent-encoded>`. Плюс ASCII-фолбэк
    // `filename="..."` для старых клиентов — без него Safari игнорирует имя.
    const asciiFallback = base.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    const encoded = encodeURIComponent(base);
    reply.header('Content-Type', mime);
    reply.header('Content-Length', String(buf.length));
    reply.header('Content-Disposition',
      (inline ? 'inline' : 'attachment') + '; filename="' + asciiFallback + '"; filename*=UTF-8\'\'' + encoded);
    // Файл личный: кэшировать в общем прокси нельзя.
    reply.header('Cache-Control', 'private, max-age=60');
    return reply.send(buf);
  });

  /**
   * Отдать существующий файл из `uploads/` или `agent_files/`.
   *
   * ── Зачем отдельный роут (05.12.2026) ──────────────────────────────────
   * `/agent-file` жёстко ограничен папкой `agent_files/{uid}` — это правильно
   * для файлов, которые Мимир создал сам. Но счета и платёжки лежат в
   * `uploads/payment-invoices/`, документы — в `uploads/tender_docs/`,
   * письма — в `uploads/mail/`. Отдавать их тем же роутом нельзя: он их
   * отвергнет как «выход за папку».
   *
   * ── Что проверяется ────────────────────────────────────────────────────
   * Тот же `safeUploadPath`, что и в инструменте: containment по корню,
   * никаких `..`, никаких внешних URL, симлинк наружу — отказ. Путь берётся
   * из query, поэтому роут не зависит от дерева папок.
   */
  fastify.get('/file', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const tools = require('../services/mimir-agent-tools');
    const rel = String(request.query.path || request.query.name || '').trim();
    if (!rel) return reply.code(400).send({ ok: false, error: 'нужен path — путь внутри uploads/ или agent_files/' });

    const safe = tools.safeUploadPath(rel, { roots: ['uploads', 'agent_files'] });
    if (!safe.ok) {
      return reply.code(/выходит|симлинк|внешние/.test(safe.error) ? 403 : 404)
        .send({ ok: false, error: safe.error });
    }

    // ── ПРАВА НА ФАЙЛ (дефект 07.12.2026, критично) ───────────────────────
    // Раньше проверялась ТОЛЬКО авторизация и containment по корню: любой
    // вошедший пользователь мог скачать любой файл, зная путь. Замер
    // верификатора: PM без прав на чужие объекты получил чужой счёт 312 КБ
    // и файл из чужой папки agent_files. Проверка контура прав у данных
    // работала (list_documents → NO_ACCESS), а файловый канал её обходил.
    //
    // Атрибуция пути: `agent_files/{ownerId}/...` — личная папка владельца;
    // `uploads/...` — общий каталог, но доступ к нему даёт только доступ к
    // объекту-источнику, поэтому для uploads проверяем роль «видит всё».
    const access = await tools.assertFilePathAccess(db, request.user, safe.rel || rel);
    if (!access.ok) {
      return reply.code(access.notFound ? 404 : 403)
        .send({ ok: false, error: access.error || 'нет доступа к файлу' });
    }

    const fsx = require('fs');
    const pathx = require('path');
    let buf;
    try {
      buf = await fsx.promises.readFile(safe.abs);
    } catch (e) {
      return reply.code(404).send({ ok: false, error: 'файл не прочитан: ' + String(e.message || '').slice(0, 120) });
    }

    const base = pathx.basename(safe.abs);
    const ext = pathx.extname(base).toLowerCase();
    const MIME = {
      '.pdf': 'application/pdf',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.xls': 'application/vnd.ms-excel',
      '.doc': 'application/msword',
      '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '.csv': 'text/csv; charset=utf-8',
      '.txt': 'text/plain; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.zip': 'application/zip',
      '.rar': 'application/vnd.rar',
      '.7z': 'application/x-7z-compressed',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.ogg': 'audio/ogg'
    };
    const mime = MIME[ext] || 'application/octet-stream';
    const inline = String(request.query.inline || '') === '1'
      && /^(application\/pdf|image\/|text\/|audio\/)/.test(mime);

    const asciiFallback = base.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    const encoded = encodeURIComponent(base);
    reply.header('Content-Type', mime);
    reply.header('Content-Length', String(buf.length));
    reply.header('Content-Disposition',
      (inline ? 'inline' : 'attachment') + '; filename="' + asciiFallback + '"; filename*=UTF-8\'\'' + encoded);
    reply.header('Cache-Control', 'private, max-age=60');
    return reply.send(buf);
  });

  fastify.get('/confirm-mode', { preHandler: [fastify.authenticate] }, async (request) => {
    const svc = require('../services/mimir-confirm-mode');
    const mode = await svc.getMode(db, request.user && request.user.id);
    return {
      ok: true,
      mode,
      modes: svc.MODES,
      irreversible: [...svc.IRREVERSIBLE],
      description: svc.describeMode(mode)
    };
  });

  fastify.post('/confirm-mode', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const svc = require('../services/mimir-confirm-mode');
    const mode = svc.normalizeMode(request.body && request.body.mode);
    // Валидация строгая: неизвестное значение — не «тихо поставим always»,
    // а отказ. Молчаливая подмена настроек — это потеря контроля.
    const want = String((request.body && request.body.mode) || '').trim().toLowerCase();
    if (!svc.MODES.includes(want)) {
      return reply.code(400).send({
        ok: false,
        error: 'неизвестный режим: ' + want,
        modes: svc.MODES
      });
    }
    try {
      await db.query('UPDATE users SET mimir_confirm_mode = $2 WHERE id = $1',
        [request.user && request.user.id, mode]);
    } catch (e) {
      // Колонки нет — миграция V539 не применена. Честно говорим, что делать.
      return reply.code(500).send({
        ok: false,
        error: 'настройка не сохранена: ' + String(e.message || '').slice(0, 120),
        hint: 'примените миграцию V539__mimir_confirm_mode'
      });
    }
    return { ok: true, mode, description: svc.describeMode(mode) };
  });

  /**
   * Файлы, созданные агентом в этой беседе (полка рядом с тендерными docs).
   * Источник — mimir_messages.metadata.files, без обхода диска.
   */
  fastify.get('/created-files', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const cid = Number(request.query && request.query.conversation_id) || 0;
    if (!cid) return reply.code(400).send({ ok: false, error: 'нужен conversation_id' });
    try {
      const own = await db.query(
        `SELECT id, user_id FROM mimir_conversations WHERE id = $1`, [cid]
      );
      const row = own.rows && own.rows[0];
      if (!row) return reply.code(404).send({ ok: false, error: 'чат не найден' });
      const uid = Number(request.user && request.user.id) || 0;
      const role = String((request.user && (request.user.role || request.user.roles)) || '');
      const seeAll = /ADMIN|DIRECTOR|HEAD_/i.test(role);
      if (!seeAll && Number(row.user_id) !== uid) {
        return reply.code(403).send({ ok: false, error: 'нет доступа к этому чату' });
      }
      const msgs = await db.query(
        `SELECT metadata, created_at FROM mimir_messages
          WHERE conversation_id = $1 AND metadata ? 'files'
          ORDER BY id DESC LIMIT 200`,
        [cid]
      );
      const seen = new Set();
      const files = [];
      for (const m of msgs.rows || []) {
        const list = (m.metadata && m.metadata.files) || [];
        const arr = Array.isArray(list) ? list : [];
        for (const f of arr) {
          if (!f || !f.url || seen.has(f.url)) continue;
          seen.add(f.url);
          files.push({
            url: f.url,
            name: f.download_name || f.name || f.file || 'файл',
            download_name: f.download_name || f.name || null,
            mime: f.mime || null,
            size: f.size || null,
            kind: f.kind || null,
            created_at: m.created_at
          });
        }
      }
      return { ok: true, files };
    } catch (e) {
      request.log.warn({ err: e.message }, '[mimir-chat] created-files');
      return reply.code(500).send({ ok: false, error: 'не удалось прочитать файлы' });
    }
  });

  fastify.get('/context', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const ref = refFrom(request.query);
    // Работа — тоже вход (А4): чат открывают из карточки работы, и там нет
    // ни тендера, ни заявки в query. Отказывать в контексте нельзя: без него
    // модель не видит ни ДВ, ни документов объекта.
    if (!ref.tender_id && !ref.pre_tender_id && !ref.work_id) {
      return reply.code(400).send({ ok: false, error: 'нужен tender_id, pre_tender_id или work_id' });
    }
    // Права на объект — та же проверка, что в /message (F-6, 18.11.2026):
    // карта документов чужого тендера тоже данные, пусть и без текстов.
    const acc = await assertTenderAccess(request.user, ref);
    if (!acc.ok) return reply.code(acc.code || 403).send({ ok: false, error: acc.error });
    try {
      const ctx = await mimirChat.loadContext(db, ref);
      // ── Объекта нет — честный 404, а не пустая карточка (А4) ────────────
      // Ссылка могла прийти из устаревшей вкладки или быть подставлена
      // руками: ADMIN проходит проверку прав до обращения к объекту, и без
      // этого на несуществующую работу/тендер отдавался 200 с пустой шапкой.
      // Проверяем именно `head.id`: `loadContext` всегда возвращает объект
      // шапки (там ID цепочки), но у несуществующего узла `id` пустой.
      if (!ctx.head || !ctx.head.id) {
        return reply.code(404).send({ ok: false, error: 'объект не найден' });
      }
      // Полные тексты НЕ отдаём: только имена, размеры, начало, роль.
      // Роль (ВОР/ТЗ/протокол) считается по имени файла: отдельной колонки в
      // БД нет, а шапке чата нужно понимать, что за документ (А2).
      const docs = ctx.docs.map((d) => {
        const chars = String(d.ocr_text || '').length;
        const role = docRole(d.original_name);
        return {
          name: d.original_name,
          chars,
          role,
          role_label: DOC_ROLE_LABEL[role] || DOC_ROLE_LABEL.other,
          head: String(d.ocr_text || '').replace(/\s+/g, ' ').trim().slice(0, 160)
        };
      });
      // Дубликаты по имени — повод для предупреждения в шапке (В3):
      // «два документа с одинаковым именем — возможно дубль».
      const nameCount = {};
      docs.forEach((d) => {
        const k = String(d.name || '').toLowerCase();
        if (k) nameCount[k] = (nameCount[k] || 0) + 1;
      });
      const duplicates = Object.keys(nameCount).filter((k) => nameCount[k] > 1);
      return {
        ok: true,
        tender: {
          id: ctx.head.id,
          title: ctx.head.tender_title || '',
          customer: ctx.head.customer_name || '',
          number: ctx.head.tender_number || '',
          status: ctx.head.status || ''
        },
        // ── Цепочка (А4, 18.11.2026) ─────────────────────────────────────
        // Фронту нужно знать, что заявка и тендер — ОДИН объект: по этим
        // полям он показывает, что чат общий, и не открывает второй.
        chain: {
          root_kind: ctx.chain.root_kind,
          root_id: ctx.chain.root_id,
          tender_id: ctx.chain.tender_id,
          pre_tender_id: ctx.chain.pre_tender_id,
          work_id: ctx.chain.work_id,
          session_uid: ctx.chain.session_uid
        },
        docs,
        // Счётчик контекста для шапки чата (А2): «12 документов · 84 тыс. символов».
        total_docs: docs.length,
        total_chars: docs.reduce((s, d) => s + (Number(d.chars) || 0), 0),
        // Дубли имён — готовая подсказка для плашки В3, чтобы фронт не считал сам.
        duplicate_names: duplicates.map((k) => {
          const found = docs.filter((d) => String(d.name || '').toLowerCase() === k)[0];
          return found ? found.name : k;
        }),
        positions: ctx.positionsCount,
        has_dv: ctx.positionsCount > 0,
        limits: {
          max_user_chars: mimirChat.MAX_USER_CHARS,
          max_history: mimirChat.MAX_HISTORY,
          doc_load_chars: mimirChat.DOC_LOAD_CHARS,
          docs_max: DOCS_MAX,
          docs_total_chars: DOCS_TOTAL_CHARS,
          model: mimirChat.MODEL
        }
      };
    } catch (e) {
      request.log.error({ err: e }, '[mimir-chat] context');
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  /**
   * Вопрос в чат. Ответ — SSE: `data: {"type":"delta","text":"..."}`.
   * Стриминг обязателен (требование РП): ждать 30 секунд молча нельзя.
   *
   * Контекст — ОДИН тендер или ОДНА заявка. Другие объекты модель не видит
   * и обсуждать их ей запрещено промптом.
   */
  fastify.post('/message', { preHandler: guard }, async (request, reply) => {
    // D-580 (WP1-1.3): при остановке сервиса (graceful drain) новые ходы не
    // принимаем — клиент увидит 503 SERVICE_DRAINING и повторит после рестарта,
    // вместо того чтобы оборвать SSE посреди разбора.
    if (DRAINING) {
      return reply.code(503).send({
        ok: false, code: 'SERVICE_DRAINING',
        error: 'Сервис перезапускается — повторите вопрос через несколько секунд'
      });
    }
    const b = request.body || {};
    const ref = refFrom(b);
    // Личный чат — когда не передан НИ ОДИН узел цепочки (включая работу).
    const isPersonal = !ref.tender_id && !ref.pre_tender_id && !ref.work_id;
    const text = String(b.text || '').trim();
    // ── Вложение без текста — это не пустое сообщение (дефект этапа 0з) ────
    // Фронт присылает `{ text: '', attached_documents: [...] }`, когда РП
    // отправил файлы без подписи. Раньше проверка `!text` срабатывала раньше
    // и отдавала 400 «пустое сообщение» — РП видел, что вложение не работает,
    // хотя файлы дошли. Теперь 400 только если ПУСТО И ТО И ДРУГОЕ.
    const hasAttach = (Array.isArray(b.attached_documents)
      && b.attached_documents.some((d) => d && d.name))
      || (b.attached_document && b.attached_document.name);
    if (!text && !hasAttach) {
      return reply.code(400).send({ ok: false, error: 'пустое сообщение' });
    }
    if (text.length > mimirChat.MAX_USER_CHARS) {
      return reply.code(413).send({
        ok: false,
        error: 'сообщение длиннее ' + mimirChat.MAX_USER_CHARS + ' символов — сократите',
        code: 'MESSAGE_TOO_LONG'
      });
    }

    // ── Права на объект (F-6, 18.11.2026) ─────────────────────────────────
    // Проверка стоит ДО создания беседы и до вызова модели: иначе чужой
    // `tender_id` открывал агентский цикл с инструментами, а те читают
    // документы, смету и табель по ID без собственных проверок прав.
    // Личный чат (без ref) сюда не попадает — его ограничивает владелец.
    //
    // Права проверяем по ОРИГИНАЛЬНОМУ ref, а не по развёрнутой цепочке:
    // «открыл заявку» = право владельца карточки, и добавление в проверку
    // тендера сузило бы доступ (участник согласования тендера не всегда
    // владелец заявки). Обратное тоже верно: доступ по тендеру достаточен,
    // даже если у тендера есть заявка.
    if (!isPersonal) {
      const acc = await assertTenderAccess(request.user, ref);
      if (!acc.ok) return reply.code(acc.code || 403).send({ ok: false, error: acc.error });
    }

    // ── Цепочка заявка → тендер → работа (А4, 18.11.2026) ─────────────────
    // Разворачиваем ссылку ДО работы с беседой: ключ беседы — корень
    // цепочки, а не тот узел, из которого открыли чат. Иначе по одному
    // объекту живут две беседы (`{tender_id:1022}` и `{pre_tender_id:1022}`),
    // и РП видит два чата про одно и то же.
    const chain = isPersonal
      ? { root_kind: 'none', root_id: null, tender_id: null, pre_tender_id: null, work_id: null, session_uid: null }
      : await resolveChain(ref);

    // ── Пилюля панели ввода ──────────────────────────────────────────────
    // include_documents — ОТКЛЮЧЁН как переключатель: полные тексты
    // документов грузятся ВСЕГДА. Флаг из тела принимаем, но игнорируем:
    // старый кэш фронта присылает false.
    // Ручные флаги глубины, поиска и форса L3 больше не читаем: это
    // выбирает сам Мимир. Старые клиенты могут прислать флаги —
    // сервер их игнорирует.
    // research_mode — подсказка «РП нажал Ресёрч»: модель сама решает,
    // вызывать ли start_research. Сервер задание заранее не создаёт.
    const researchMode = b.research_mode === true;

    // ── Беседа: одна на ref + пользователь ────────────────────────────────
    // Повторное открытие тендера продолжает существующий чат, а не плодит
    // новые. Для личного чата ключ — metadata.kind = 'personal'.
    let conversationId = Number(b.conversation_id) || 0;

    // ── Чужую беседу не продолжаем (F-6, 18.11.2026) ──────────────────────
    // `conversation_id` приходит из тела запроса, то есть его можно подставить
    // руками. Без этой проверки ответ, карточки подтверждений и записи легли
    // бы в переписку другого РП. Права на ОБЪЕКТ проверены выше, но запись
    // в чужую беседу — отдельное действие, и она разрешена только владельцу.
    if (conversationId) {
      try {
        const own = (await db.query(
          'SELECT user_id FROM mimir_conversations WHERE id = $1', [conversationId]
        )).rows[0];
        const isAdmin = String(request.user.role || '') === 'ADMIN';
        if (!own || (Number(own.user_id) !== Number(request.user.id) && !isAdmin)) {
          return reply.code(403).send({ ok: false, error: 'нет доступа к этому чату' });
        }
      } catch (e) {
        request.log.warn({ err: e.message }, '[mimir-chat] conversation access');
        return reply.code(500).send({ ok: false, error: 'не удалось проверить беседу' });
      }
    }

    try {
      if (!conversationId) {
        // ── Ключ беседы — КОРЕНЬ цепочки (А4, 18.11.2026) ────────────────
        // Требование заказчика: «если создана работа по тендеру и заявке —
        // это один и тот же чат». Раньше беседа искалась по тому узлу, из
        // которого открыли чат, и на проде по одному объекту появились две
        // беседы: id 1215 `{tender_id:1022}` и id 1216
        // `{pre_tender_id:1022}`.
        //
        // Теперь сначала ищем по корню (заявка главнее тендера), но
        // ТОЛЬКО по корню искать нельзя: старые беседы созданы с одним
        // ключом, и РП потерял бы историю. Поэтому одним запросом ищем три
        // варианта, а приоритет задаёт ORDER BY: корень → тендер → заявка.
        // Найденное — переиспользуем, дубликат не создаём.
        const chainTenderId = chain.tender_id || null;
        const chainPreId = chain.pre_tender_id || null;
        const personal = !chainTenderId && !chainPreId && !chain.work_id;

        // D-585 (21.12.2026): «+ Новый чат» должен создавать НОВУЮ личную
        // беседу, а не переиспользовать последнюю. Клиент шлёт new_chat:true
        // (conversation_id:null); раньше сервер искал любую личную беседу
        // user_id и возвращал её → новый чат продолжал 2272.
        const wantNew = b.new_chat === true || b.force_new === true;
        const found = (wantNew && personal) ? null : (await db.query(
          `SELECT id FROM mimir_conversations
            WHERE user_id = $1
              AND (
                ($2::text IS NOT NULL AND metadata->>'pre_tender_id' = $2)
                OR ($3::text IS NOT NULL AND metadata->>'tender_id' = $3)
                OR ($5::text IS NOT NULL
                    AND COALESCE(metadata->>'tender_id','') = ''
                    AND COALESCE(metadata->>'pre_tender_id','') = ''
                    AND metadata->>'work_id' = $5)
                OR ($4::boolean
                    AND COALESCE(metadata->>'kind','') = 'personal'
                    AND COALESCE(metadata->>'tender_id','') = ''
                    AND COALESCE(metadata->>'pre_tender_id','') = ''
                    AND COALESCE(metadata->>'work_id','') = '')
              )
            ORDER BY (CASE
                       WHEN $2::text IS NOT NULL AND metadata->>'pre_tender_id' = $2 THEN 0
                       WHEN $3::text IS NOT NULL AND metadata->>'tender_id' = $3 THEN 1
                       WHEN $5::text IS NOT NULL AND metadata->>'work_id' = $5 THEN 2
                       ELSE 3
                     END), id DESC
            LIMIT 1`,
          [
            request.user.id,
            chainPreId ? String(chainPreId) : null,
            chainTenderId ? String(chainTenderId) : null,
            personal,
            // Работа как корень (А4): у неё нет ни тендера, ни заявки, и без
            // этой ветки каждый вход из карточки работы создавал бы новый
            // чат, теряя историю.
            (!chainTenderId && !chainPreId && chain.work_id) ? String(chain.work_id) : null
          ]
        )).rows[0];
        if (found) conversationId = found.id;
        else {
          // В metadata пишем ВСЮ цепочку, а не только открытый узел: без
          // этого список `/chats` не смог бы показать один и тот же чат и в
          // карточке заявки, и в карточке тендера.
          const md = personal
            ? { kind: 'personal' }
            : {
              tender_id: chainTenderId || null,
              pre_tender_id: chainPreId || null,
              work_id: chain.work_id || null,
              root_kind: chain.root_kind || 'none',
              root_id: chain.root_id || null
            };

          let title = 'Новый чат';
          if (personal) {
            // Личный чат называем по первой реплике — как Cursor и DeepSeek.
            // Если РП отправил только файл без подписи, темы нет: берём имя
            // вложения, иначе останется заглушка до первого вопроса.
            const firstMsg = text
              || (Array.isArray(b.attached_documents) && b.attached_documents[0]
                && b.attached_documents[0].name)
              || (b.attached_document && b.attached_document.name) || '';
            title = await personalChatTitle(String(firstMsg || ''), request.log);
          } else if (chainPreId) {
            const p = (await db.query(
              'SELECT work_title, work_description FROM pre_tender_requests WHERE id=$1', [chainPreId]
            )).rows[0];
            title = 'Заявка ' + chainPreId
              + (p && (p.work_title || p.work_description) ? ' — ' + String(p.work_title || p.work_description).slice(0, 50) : '');
          } else if (chainTenderId) {
            const t = (await db.query('SELECT tender_number, tender_title FROM tenders WHERE id=$1', [chainTenderId])).rows[0];
            title = 'Тендер ' + ((t && (t.tender_number || t.id)) || chainTenderId);
          } else if (chain.work_id) {
            const w = (await db.query(
              `SELECT work_number, work_title FROM works WHERE id=$1`, [chain.work_id]
            ).catch(() => ({ rows: [] }))).rows[0];
            title = 'Работа ' + ((w && (w.work_number || w.id)) || chain.work_id)
              + (w && w.work_title ? ' — ' + String(w.work_title).slice(0, 50) : '');
          }
          const ins = await db.query(
            `INSERT INTO mimir_conversations (user_id, title, metadata, created_at, updated_at)
             VALUES ($1,$2,$3::jsonb,NOW(),NOW()) RETURNING id`,
            [request.user.id, title.slice(0, 200), JSON.stringify(md)]
          );
          conversationId = ins.rows[0].id;
        }
      }
    } catch (e) {
      request.log.warn({ err: e.message }, '[mimir-chat] conversation ensure');
      conversationId = 0;
    }

    // ── Защита от параллельных прогонов в ОДНОЙ беседе (дефект 15.12.2026) ─
    // Два запроса в одну беседу (Руслан Зубань, 15.12.2026: «?» ушёл, пока
    // первый ход ещё шёл) порождали два прогона одновременно. Оба писали
    // ответ и метаданные в «последнее assistant-сообщение» — ответ одного
    // затирал другой, а одна строка оставалась пустой навсегда.
    //
    // ── Что было не так с прошлой проверкой ─────────────────────────────
    // Проверка «есть ли running в БД» НЕ атомарна: два запроса, пришедшие
    // в одну миллисекунду, оба читают пустоту и оба идут дальше. На проде
    // 15.12 было именно это: 15:09:09 стартовал прогон 419, в 15:11:30 —
    // прогон 420 в той же беседе (Руслан открыл чат вторым клиентом с
    // другого IP `178.88.32.160`).
    //
    // ── Три эшелона (быстрый → надёжный) ────────────────────────────────
    //   1. `RUNNING_CONVERSATIONS` — Map в памяти процесса. Захват
    //      синхронный, до первого await: два параллельных запроса одного
    //      процесса разводятся ДЕТЕРМИНИРОВАННО. Это и был реальный случай.
    //   2. Проверка `running` в БД — для второго процесса/после рестарта.
    //   3. Unique-индекс `uq_mimir_runs_running` (V501) — последняя защита:
    //      если оба первых эшелона проскочили, вставка второй строки упадёт
    //      с 23505, и мы вернём тот же 409, а не второй ответ.
    //
    // Второй клиент по 409 показывает «Мимир отвечает · N с», блокирует
    // отправку и подхватывает ответ поллингом — текст не теряется.
    // ── D-580 (WP5): ввод во время ответа — Steer / очередь ───────────────
    // Если беседа занята и клиент прислал mode='steer'|'queue' — не 409, а
    // 202: сообщение ложится в mimir_message_inbox (V580). Без mode (старый
    // клиент) поведение 409 сохраняется для обратной совместимости.
    const inboxMode = (b.mode === 'steer' || b.mode === 'queue') ? b.mode : null;
    if (conversationId) {
      // Эшелон 1: синхронный захват. Выполняется до любых await ниже.
      const runningInfo = RUNNING_CONVERSATIONS.get(conversationId);
      if (runningInfo) {
        if (inboxMode) {
          const inbox = require('../services/mimir-inbox');
          const enq = await inbox.enqueue(db, {
            conversationId, userId: request.user.id, runId: runningInfo.runId || null,
            mode: inboxMode, text, attachments: b.attached_documents || null,
          });
          if (!enq.ok) return reply.code(enq.code === 'INBOX_FULL' ? 429 : 500).send({ ok: false, error: enq.error });
          request.log.info({ conversationId, inbox_id: enq.row.id, mode: inboxMode }, '[mimir-chat] inbox enqueue (steer/queue)');
          return reply.code(202).send({
            ok: true, queued: true, id: enq.row.id, mode: inboxMode,
            run_id: runningInfo.runId || null, message: 'Передано Мимиру'
          });
        }
        return reply.code(409).send({
          ok: false,
          code: 'RUN_IN_PROGRESS',
          error: 'Мимир ещё отвечает на предыдущий вопрос — дождитесь ответа',
          run_id: runningInfo.runId || null,
          started_at: runningInfo.startedAt || null
        });
      }
      // Эшелон 2: другой процесс (или упавший прогон, не закрытый sweeper'ом).
      try {
        const busy = (await db.query(
          `SELECT id, started_at, updated_at,
                  EXTRACT(EPOCH FROM (NOW() - updated_at)) / 60 AS stale_min
             FROM mimir_chat_runs
            WHERE conversation_id = $1 AND status = 'running'
              AND updated_at > NOW() - INTERVAL '30 minutes'
            ORDER BY id DESC LIMIT 1`,
          [conversationId]
        )).rows[0];
        if (busy) {
          if (inboxMode) {
            const inbox = require('../services/mimir-inbox');
            const enq = await inbox.enqueue(db, {
              conversationId, userId: request.user.id, runId: Number(busy.id) || null,
              mode: inboxMode, text, attachments: b.attached_documents || null,
            });
            if (!enq.ok) return reply.code(enq.code === 'INBOX_FULL' ? 429 : 500).send({ ok: false, error: enq.error });
            return reply.code(202).send({
              ok: true, queued: true, id: enq.row.id, mode: inboxMode,
              run_id: Number(busy.id) || null, message: 'Передано Мимиру'
            });
          }
          return reply.code(409).send({
            ok: false,
            code: 'RUN_IN_PROGRESS',
            error: 'Мимир ещё отвечает на предыдущий вопрос — дождитесь ответа',
            run_id: Number(busy.id) || null,
            started_at: busy.started_at || null
          });
        }
      } catch (e) {
        request.log.warn({ err: e.message }, '[mimir-chat] run lock check');
      }
    }

    // Захват in-process лока. Отпускается в finally ниже; если процесс
    // упадёт — запись умрёт вместе с процессом, и второй клиент не залипнет.
    const lockStamp = Date.now();
    if (conversationId) {
      RUNNING_CONVERSATIONS.set(conversationId, { runId: null, startedAt: new Date(lockStamp).toISOString() });
    }
    const releaseConversationLock = () => {
      if (!conversationId) return;
      const cur = RUNNING_CONVERSATIONS.get(conversationId);
      // Снимаем только СВОЙ захват: если его перезаписал следующий запрос
      // (чего быть не должно), чужой лок не трогаем.
      if (cur && cur.startedAt === new Date(lockStamp).toISOString()) {
        RUNNING_CONVERSATIONS.delete(conversationId);
      }
    };

    // ── Вопрос РП сохраняем СРАЗУ (дефект 17.11.2026) ────────────────────
    // Раньше вопрос и ответ писались ОДНИМ запросом в конце стрима под
    // условием `if (conversationId && full)`. Если интернет пропадал во
    // время ответа, `full` оставался пустым — и вопрос РП тоже исчезал:
    // после восстановления связи в истории не было ни вопроса, ни ответа.
    // Теперь вопрос фиксируется до обращения к модели, ответ — отдельной
    // строкой, которую дописываем по мере поступления.
    //
    // `assistantMessageId` — id ЭТОЙ строки ответа. Раньше сохранение шло в
    // `ORDER BY id DESC LIMIT 1`, то есть в «последнее assistant-сообщение».
    // Когда два запроса шли по одной беседе параллельно (дефект 15.12.2026,
    // беседа 1272: прогоны 419 и 420), закончившийся вторым писал свой ответ
    // в чужую строку, а его строка оставалась пустой. Теперь каждый ответ
    // пишется ровно в свою строку.
    let assistantMessageId = 0;
    if (conversationId) {
      try {
        await db.query(
          `INSERT INTO mimir_messages (conversation_id, role, content, created_at)
           VALUES ($1,'user',$2,NOW())`,
          [conversationId, text.slice(0, 20000)]
        );
        const insAsst = await db.query(
          `INSERT INTO mimir_messages (conversation_id, role, content, created_at)
           VALUES ($1,'assistant','',NOW()) RETURNING id`,
          [conversationId]
        );
        assistantMessageId = Number(insAsst.rows[0] && insAsst.rows[0].id) || 0;
        await db.query(
          `UPDATE mimir_conversations
              SET message_count = (SELECT count(*) FROM mimir_messages WHERE conversation_id = $1),
                  last_message_at = NOW(),
                  last_message_preview = $2,
                  updated_at = NOW()
            WHERE id = $1`,
          [conversationId, text.slice(0, 200)]
        );
      } catch (e) {
        request.log.warn({ err: e.message }, '[mimir-chat] save user message');
      }
    }

    // ── Журнал прогона (F-5, 18.11.2026) ─────────────────────────────────
    // Запись создаётся ДО обращения к модели: если процесс упадёт посередине
    // разбора, в таблице останется `running` с нашим pid, и `resumeStaleRuns`
    // при следующем старте честно пометит прогон `interrupted` вместо
    // молчаливого исчезновения. Ошибки журнала не мешают ответу.
    const runId = await startChatRun(db, request.log, {
      conversationId,
      userId: Number(request.user.id) || 0,
      // Цепочка, а не открытый узел: в журнале должно быть видно весь объект,
      // иначе прогон по заявке выглядит как «прогон без тендера» и по нему
      // нельзя восстановить, что именно разбирали.
      tenderId: chain.tender_id || null,
      preTenderId: chain.pre_tender_id || null
    });

    // Лок уже захвачен; дозаписываем в него id прогона — по нему клиент
    // показывает «Мимир отвечает» и понимает, к чему подключаться.
    if (conversationId && RUNNING_CONVERSATIONS.has(conversationId)) {
      const cur = RUNNING_CONVERSATIONS.get(conversationId) || {};
      RUNNING_CONVERSATIONS.set(conversationId, Object.assign({}, cur, { runId }));
    }

    let ctx = null;
    try {
      if (!isPersonal) ctx = await mimirChat.loadContext(db, ref);
    } catch (e) {
      // Контекст не прочитан — хода не будет. Прогон закрываем сразу:
      // иначе он останется `running` и через час попадёт в `interrupted`,
      // хотя ничего не выполнялось.
      await touchChatRun(db, request.log, runId, {
        status: 'error',
        errorText: 'контекст не прочитан: ' + e.message,
        finished: true
      });
      return reply.code(500).send({ ok: false, error: e.message });
    }

    // ── Объекта нет — не запускаем агентский цикл (А4) ───────────────────
    // Без контекста модель звала бы инструменты «в пустоту» и отвечала по
    // прочеркам, тратя ход. 404 честнее: РП видит, что объект не найден.
    if (!isPersonal && (!ctx || !ctx.head || !ctx.head.id)) {
      await touchChatRun(db, request.log, runId, {
        status: 'error',
        errorText: 'объект не найден',
        finished: true
      });
      return reply.code(404).send({ ok: false, error: 'объект не найден' });
    }

    // ── Контрагент и заявка (требование РП 17.11.2026) ────────────────────
    let customerDigest = '';
    let requestDigest = '';
    try {
      if (ctx && ctx.head) {
        const cc = await mimirChat.loadCustomerContext(db, {
          inn: ctx.head.customer_inn,
          name: ctx.head.customer_name
        });
        if (cc) customerDigest = mimirChat.buildCustomerDigest(cc);
      }
      // Заявку берём из ЦЕПОЧКИ, а не из запроса (А4): чат, открытый по
      // тендеру, созданному из заявки, должен видеть карточку заявки — иначе
      // теряется переписка-источник, вложения письма и статус канбана.
      const digestPreId = chain.pre_tender_id || ref.pre_tender_id;
      if (digestPreId) {
        const rc = await mimirChat.loadRequestContext(db, digestPreId);
        if (rc) {
          requestDigest = mimirChat.buildRequestDigest(rc);
          if (!customerDigest && rc.card) {
            const cc2 = await mimirChat.loadCustomerContext(db, {
              inn: rc.card.customer_inn, name: rc.card.customer_name
            });
            if (cc2) customerDigest = mimirChat.buildCustomerDigest(cc2);
          }
        }
      }
    } catch (e) {
      request.log.warn({ err: e.message }, '[mimir-chat] customer context');
    }

    // ── Мягкая проверка темы (этап 0и) ───────────────────────────────────
    // НЕ блокирует запрос: только добавляет подсказку в промпт, если тема
    // похожа на явный офтоп. Решает модель, а не регексп — жёсткий фильтр
    // давал бы ложные отказы на «какой диаметр» и «сколько будет стоить».
    // Выключатель — settings.mimir_topic_guard (без деплоя).
    let topicHint = '';
    let topicState = null;
    try {
      const topicGuard = require('../services/topic-guard');
      const row = (await db.query(
        "SELECT value_json FROM settings WHERE key = 'mimir_topic_guard' LIMIT 1"
      ).catch(() => ({ rows: [] }))).rows[0];
      let enabled = true;   // по умолчанию включено
      if (row && row.value_json != null) {
        let v = row.value_json;
        /* D-560r (линт `no-self-assign`): в catch стояло `v = v` — присваивание
           самого себя, то есть пустая операция. Замысел был «оставить строку
           как есть, если это не JSON»; это и так происходит без присваивания. */
        if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { /* не JSON — оставляем строку */ } }
        if (v === false || v === 'off' || v === 0) enabled = false;
        if (v && typeof v === 'object' && (v.enabled === false || v.value === 'off')) enabled = false;
      }
      topicState = topicGuard.checkTopic(text, { enabled });
      if (topicState) topicHint = '\n\n## ПРОВЕРЬ ТЕМУ\n' + topicState.hint;
    } catch (e) {
      request.log.warn({ err: e.message }, '[mimir-chat] topic guard');
    }

    // ── Каталог файлов беседы (15.12.2026) ──────────────────────────────
    // Личный чат раньше был СЛЕПЫМ: статический промпт без перечня файлов.
    // Теперь модель в любом чате видит, что у неё есть, и может прочитать
    // выборочно по source:id. Полных текстов в карте нет — только имена.
    let filesMap = '';
    try {
      const chatFiles = require('../services/mimir-chat-files');
      // Документы объекта регистрируем в каталоге лениво: карта документов
      // уже загружена для промпта, второй раз в базу не ходим за текстом.
      if (!isPersonal && ctx && Array.isArray(ctx.docs) && conversationId) {
        for (const d of ctx.docs.slice(0, 200)) {
          if (!d || !d.id) continue;
          await chatFiles.linkExisting(db, {
            conversationId,
            userId: Number(request.user && request.user.id) || 0,
            source: 'doc',
            sourceId: String(d.id),
            name: String(d.original_name || d.filename || 'документ'),
            mime: d.mime_type || '',
            size: Number(d.size) || 0,
            chars: String(d.ocr_text || '').length
          });
        }
      }
      const list = conversationId ? await chatFiles.listFiles(db, conversationId) : [];
      filesMap = chatFiles.buildFilesMap(list);
    } catch (e) {
      request.log.warn({ err: e.message }, '[mimir-chat] files map');
    }
    // Фрагмент промпта — один и тот же для личного и тендерного чата:
    // модель должна учиться одному способу чтения.
    const filesBlock = filesMap
      ? '\n\n## ФАЙЛЫ (каталог; полных текстов здесь нет)\n' + filesMap
        + '\n\nЧтобы прочитать: read_file(source, id, offset, limit). '
        + 'Документ длиннее лимита — дочитывай по offset, пока не придёт '
        + '«[документ прочитан полностью]». Найти нужное по всем файлам — search_files. '
        + 'НЕ спрашивай РП, какие файлы есть: они перечислены здесь.'
      : '';

    let system = (isPersonal
      ? [
        'Ты — Мимир, инженер-сметчик компании «Асгард-Сервис».',
        'Это личный чат без привязки к тендеру: помогаешь с расчётами, нормами,',
        'формулировками писем. Отвечай по-русски, коротко и по делу.',
        'Числа не выдумывай: если данных нет — скажи прямо.',
        'Все рассуждения веди только на русском — их видит РП.',
        'Регламент: сначала проверь — потом отвечай. После любой записи',
        'проверь фактическое состояние (verify_card_write / повторное чтение)',
        'и только потом говори «сделано»; не подтвердилось — скажи прямо.',
        filesBlock,
        // Личный чат — главный источник офтопа: сюда приходят «просто
        // поговорить». Ограничение темы здесь нужнее всего.
        '',
        mimirChat.TOPIC_GUARD
      ].join('\n')
      : mimirChat.buildSystemPrompt({
        title: ctx.head.tender_title,
        customer: ctx.head.customer_name,
        number: ctx.head.tender_number,
        status: ctx.head.status,
        // ── ID для инструментов (F-1, 18.11.2026) ─────────────────────────
        // Без этих четырёх значений модель не может адресовать 12 из 29
        // инструментов (tender_id), 7 (work_id) и 5 (session_uid).
        // `head` собирает их из цепочки — отсюда только передаём.
        tender_id: ctx.head.tender_id,
        pre_tender_id: ctx.head.pre_tender_id,
        work_id: ctx.head.work_id,
        session_uid: ctx.head.session_uid,
        // ── Цепочка (А4, 18.11.2026) ────────────────────────────────────
        // Отдельный блок: модель должна видеть, что заявка и тендер — ОДИН
        // объект, иначе на вопрос по заявке отвечает «по тендеру данных нет».
        chain: ctx.chain,
        docMap: ctx.docMap,
        analysis: ctx.analysis,
        dv: ctx.dv,
        mtr: ctx.mtr,
        plan: ctx.plan,
        smeta: ctx.smeta,
        // ── Полный доступ (этап 0н) ────────────────────────────────────────
        // Руководителю правило «только этот тендер» запрещало бы ровно то,
        // что ему нужно: вопрос про другой объект и сводку по базе.
        seeAll: seesAll(request.user && request.user.role)
      }) + (customerDigest ? '\n\n## КОНТРАГЕНТ\n' + customerDigest : '')
        + (requestDigest ? '\n\n## ЗАЯВКА\n' + requestDigest : '')
        + filesBlock)
      // ── Предупреждения о данных (В3, 18.11.2026) ───────────────────────
      // Инструкция нужна и в личном чате: там РП присылает файл и просит
      // проверить объёмы — противоречия он должен увидеть плашкой.
      + CONCERN_INSTRUCTION
      // ── Подсказка по теме (этап 0и) ────────────────────────────────────
      + topicHint;

    // ── Уровень L1/L2/L3 + конспект исследования (18.12.2026) ────────────
    const researchSvc = require('../services/mimir-research');
    const skillsSvc = require('../services/mimir-skills');
    const tracesSvc = require('../services/mimir-chat-traces');
    // D-580 (WP2-2.1): ключ объекта для заметок исследования — корень
    // цепочки (tender-2272 / pre_tender-900 / work-55) или 'general' для
    // личного чата. Заметки 2272 больше не пересказываются в другом объекте.
    const researchObjectKey = (ctx && ctx.chain && ctx.chain.root)
      ? String(ctx.chain.root)
      : ((chain && chain.root) ? String(chain.root) : 'general');
    let taskLevel = researchSvc.classifyLevel(text);
    // Вид задачи: export — нужен файл/выгрузка; ordinary — многошаговый вопрос
    // (широкий бюджет без L3-чек-листа, чтобы не обрываться на 14 вызовах).
    let taskKind = researchSvc.classifyTaskKind(text);
    let researchState = null;
    let researchSameTopic = true;
    try {
      researchState = await researchSvc.loadState(db, conversationId, { objectKey: researchObjectKey });
      // D-585 (21.12.2026): старый L3-разбор не должен всплывать в новом
      // вопросе. Живой баг: в личном чате после разбора 2272 на «Привет» и
      // «Кто такой Хосе» Мимир продолжал 2272 (цель/чек-лист/заметки были
      // в промпте на любом уровне). Теперь:
      //  - L3-план/заметки печатаются только на L3 (см. buildResearchPromptBlock);
      //  - новый L3 по ДРУГОЙ теме начинает план заново (fresh), старые
      //    заметки/выводы не наследуются;
      //  - «продолжи»/«дальше» по старой теме — продолжают.
      const contToken = /продолж|дальше|ещё\s+раз|еще\s+раз|а\s+что\s+с|уточн|^\s*(?:делай|давай|жми|поехали)/i.test(String(text || ''));
      // Продолжение после обрыва по бюджету: не начинаем снова с L1-лимита
      // (беседа 1293: «продолжай»/«делай» четыре хода подряд упирались в 14 вызовов).
      if (contToken && taskKind !== 'export') taskKind = 'continue';
      // Любой вопрос — широкий бюджет: тематика/уровень не должны насмерть
      // упирать модель в 14 вызовов. L1 как «короткий факт» — это про ответ,
      // а не про запрет на инструменты. L3-чек-лист по-прежнему только на L3.
      if (taskKind === 'normal') taskKind = 'ordinary';
      researchSameTopic = isSameResearchTopic(researchState && researchState.goal, text) || contToken;
      if (researchState && researchState.status === 'running' && researchState.level === 'L3'
        && taskLevel === 'L1' && String(text || '').length < 80 && contToken) {
        taskLevel = 'L3';
      }
      if (taskLevel === 'L3' && researchState && !researchSameTopic && !contToken) {
        researchState = null; // новый разбор с чистого листа
      }
    } catch (_) { /* таблица может ещё не быть */ }
    // ── L3: план и конспект существуют ДО первого шага (18.12.2026) ──────
    // Раньше чек-лист появлялся только после research_plan от модели. Если
    // она забывала его вызвать (или контекст сжался), заметки не вели.
    // Теперь на L3 состояние создаём сами; модель только дополняет его.
    if (taskLevel === 'L3' && conversationId) {
      try {
        if (!researchState || !Array.isArray(researchState.checklist) || !researchState.checklist.length) {
          const goalLine = String(text || '').replace(/\s+/g, ' ').slice(0, 400);
          researchState = await researchSvc.ensurePlan(db, conversationId, {
            level: 'L3',
            goal: goalLine,
            objectKey: researchObjectKey,
            fresh: !researchSameTopic,
          }, { objectKey: researchObjectKey });
        } else if (researchState.status === 'done' && researchSameTopic) {
          // Продолжение уже начатого исследования: статус снова running
          researchState = await researchSvc.saveState(db, conversationId, {
            level: 'L3',
            goal: researchState.goal || String(text || '').slice(0, 400),
            checklist: researchState.checklist,
            notes: researchState.notes || [],
            findings: researchState.findings || {},
            status: 'running',
          }, { objectKey: researchObjectKey });
        }
      } catch (_) { /* план не критичен для хода */ }
    }
    const levelLimits = researchSvc.limitsForTask(taskLevel, taskKind);
    let turnIterations = levelLimits.iterations;
    let turnBudgetMs = levelLimits.budgetMs;
    // ── D-580 (WP7): личная память пользователя между чатами ──────────────
    // Уважает memory_enabled и memory:false (временный чат без памяти).
    let memoryBlock = '';
    try {
      if (b.memory !== false) {
        const memorySvc = require('../services/mimir-memory');
        memoryBlock = await memorySvc.loadMemoryBlock(db, request.user.id, { objectKey: researchObjectKey });
      }
    } catch (_) { /* память не валит ход */ }
    system = system
      + '\n\n' + researchSvc.buildResearchPromptBlock({
        level: taskLevel,
        goal: researchState && researchState.goal,
        checklist: researchState && researchState.checklist,
        notes: researchState && researchState.notes,
        status: researchState && researchState.status,
        // D-585: тендерный плейбук — только для тендерного контекста/вопроса.
        tenderDomain: !isPersonal || researchObjectKey !== 'general'
          || /тендер|смет|просч|заявк|заказчик|контрагент|ведомост|КП\b|ТКП/i.test(String(text || '')),
      })
      + (memoryBlock ? '\n\n' + memoryBlock : '')
      + '\n\n' + skillsSvc.verifyGateBrief()
      + '\n\n' + skillsSvc.skillsPromptHint()
      + (researchMode
        ? '\n\n## РЕЖИМ: РЕСЁРЧ\n'
          + 'РП нажал «Ресёрч» — запусти start_research по теме вопроса. '
          + 'Если вопрос тривиальный, скажи, что глубокий ресёрч не нужен, и ответь обычным ходом.'
        : '');

    // Трасса прогона (V575): пишется после классификации, до стрима.
    let traceId = null;
    let traceToolCalls = [];
    try {
      traceId = await tracesSvc.startTrace(db, {
        runId,
        conversationId,
        userId: Number(request.user.id) || 0,
        level: taskLevel,
        question: text,
      });
    } catch (_) { /* журнал трассы не валит ход */ }

    // ── Авто-контекст: полные тексты документов (А2, 18.11.2026) ─────────
    // Требование заказчика: «зачем нужна кнопка документы, почему нельзя
    // сделать так же, как сделал курсор». Кнопки больше нет — тексты идут в
    // промпт КАЖДЫЙ ход. Лимиты из плана: до 10 файлов и до 90 тыс. символов.
    // Порядок загрузки — по весу роли, а не по размеру: сначала ведомость
    // объёмов (основа расчёта), затем ТЗ, затем протоколы, дальше прочее.
    // Крупный файл не должен вытеснять ТЗ только потому, что он «жирнее».
    let docsBlock = '';
    if (ctx && Array.isArray(ctx.docs) && ctx.docs.length) {
      let used = 0;
      const parts = [];
      const sorted = ctx.docs.slice().sort((a, b) => {
        const wa = DOC_ROLE_WEIGHT[docRole(a.original_name)] ?? DOC_ROLE_WEIGHT.other;
        const wb = DOC_ROLE_WEIGHT[docRole(b.original_name)] ?? DOC_ROLE_WEIGHT.other;
        // Внутри одной роли — крупный документ первым: у него больше шансов
        // содержать основной текст, а не подпись или скан-обложку.
        if (wa !== wb) return wa - wb;
        return String(b.ocr_text || '').length - String(a.ocr_text || '').length;
      });
      for (const d of sorted.slice(0, DOCS_MAX)) {
        const raw = String(d.ocr_text || '').trim();
        if (!raw) continue;
        const room = DOCS_TOTAL_CHARS - used;
        if (room <= 500) break;
        const chunk = raw.slice(0, room);
        used += chunk.length;
        parts.push('=== ' + String(d.original_name || 'документ') + ' ['
          + (DOC_ROLE_LABEL[docRole(d.original_name)] || DOC_ROLE_LABEL.other) + '] ===\n' + chunk
          + (chunk.length < raw.length ? '\n…(документ усечён: всего ' + raw.length + ' симв.)' : ''));
      }
      if (parts.length) {
        docsBlock = '\n\n## ПОЛНЫЕ ТЕКСТЫ ДОКУМЕНТОВ\n'
          + (used >= DOCS_TOTAL_CHARS
            ? '(объём ограничен ' + Math.round(DOCS_TOTAL_CHARS / 1000) + ' тыс. символов)\n' : '')
          + parts.join('\n\n');
      }
    }

    // История: последние N сообщений, чтобы не раздувать контекст.
    const hist = (Array.isArray(b.history) ? b.history : [])
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && m.content)
      .slice(-mimirChat.MAX_HISTORY)
      .map((m) => ({ role: m.role, content: String(m.content).slice(0, mimirChat.MAX_USER_CHARS) }));

    // ── Документы, которые РП прислал кнопкой ─────────────────────────────
    // Поддерживаем ОБА формата:
    //  • `attached_documents: [...]` — новый, до 50 файлов за раз;
    //  • `attached_document: {...}` — старый (один файл), чтобы кэш фронта
    //    после выкатки не «потерял» вложение.
    //
    // Общий лимит текста на все документы — DOC_LOAD_CHARS. Делим его между
    // файлами поровну: иначе первый большой файл съел бы весь бюджет, и
    // остальные девять пришли бы модели пустыми («документов нет»).
    const docList = [];
    if (Array.isArray(b.attached_documents)) {
      for (const d of b.attached_documents) {
        if (d && d.name) docList.push(d);
      }
    }
    if (!docList.length && b.attached_document && b.attached_document.name) {
      docList.push(b.attached_document);
    }
    let attach = '';
    if (docList.length) {
      const total = mimirChat.DOC_LOAD_CHARS;
      const each = Math.max(4000, Math.floor(total / docList.length));
      const parts = [];
      for (let i = 0; i < docList.length; i += 1) {
        const d = docList[i];
        const body = String(d.text || '').slice(0, each);
        parts.push('## ДОКУМЕНТ ' + (i + 1) + ' ИЗ ' + docList.length + ': '
          + String(d.name).slice(0, 120)
          + (body.length < String(d.text || '').length
            ? ' (обрезан до ' + Math.round(each / 1000) + ' тыс. симв.)'
            : '')
          + '\n' + body);
      }
      attach = '\n\nРП прислал документы (' + docList.length + '). Разбери их вместе, '
        + 'не по одному:\n\n' + parts.join('\n\n');
    }

    // ── Продолжение после чек-листа (ask_options) ─────────────────────────
    // Предыдущий ход мог остановиться на вопросе («Жду ответа: …»). Ответ РП
    // приходит обычной репликой — без tool_calls в истории модель часто
    // отвечает «понял» и встаёт. Явно толкаем продолжить инструментами.
    let checklistNudge = '';
    if (conversationId) {
      try {
        const prevQ = await db.query(
          `SELECT content, metadata FROM mimir_messages
            WHERE conversation_id = $1 AND role = 'assistant'
              AND COALESCE(content, '') <> ''
            ORDER BY id DESC LIMIT 1`,
          [conversationId]
        );
        const prow = prevQ.rows && prevQ.rows[0];
        const pcontent = String((prow && prow.content) || '');
        let steps = (prow && prow.metadata && prow.metadata.steps) || [];
        if (typeof steps === 'string') {
          try { steps = JSON.parse(steps); } catch (_) { steps = []; }
        }
        const hasQ = Array.isArray(steps) && steps.some((s) => s && s.kind === 'question');
        if (hasQ || /^Жду ответа:/i.test(pcontent)) {
          const qText = hasQ
            ? String((steps.filter((s) => s && s.kind === 'question').slice(-1)[0] || {}).question || '')
            : pcontent.replace(/^Жду ответа:\s*«?/, '').replace(/»?\.\s*$/, '');
          checklistNudge = '\n\n[СЛУЖЕБНО] РП только что ответил на чек-лист'
            + (qText ? ' («' + qText.slice(0, 180) + '»)' : '')
            + '. Его выбор: «' + String(text).slice(0, 200) + '». '
            + 'Немедленно продолжай прерванную задачу ИНСТРУМЕНТАМИ. '
            + 'Не останавливайся на коротком «понял/принял/хорошо».';

          // ── Фиксируем сам факт ответа в steps (15.12.2026) ────────────
          // Без этого после F5 карточка снова выглядела невыбранной: РП
          // нажимал вариант, уходил и не понимал, приняли ли ответ. За 72
          // часа на проде — 2 вопроса и 0 отвеченных.
          if (hasQ) {
            try {
              const nextSteps = steps.map((s) => {
                if (!s || s.kind !== 'question' || s.answered === true) return s;
                return Object.assign({}, s, {
                  answered: true,
                  answer: String(text).slice(0, 500),
                  answered_at: new Date().toISOString()
                });
              });
              await db.query(
                `UPDATE mimir_messages
                    SET metadata = COALESCE(metadata, '{}'::jsonb)
                                || jsonb_build_object('steps', $2::jsonb)
                  WHERE id = $1`,
                [Number(prow.id) || 0, JSON.stringify(nextSteps.slice(0, 200))]
              );
            } catch (e) {
              request.log.warn({ err: e.message }, '[mimir-chat] question answered');
            }
          }

          await db.query(
            `UPDATE mimir_chat_runs SET status = 'done', finished_at = COALESCE(finished_at, NOW()),
                    updated_at = NOW()
              WHERE conversation_id = $1 AND status = 'awaiting_user'`,
            [conversationId]
          ).catch(() => {});
        }
      } catch (e) {
        request.log.warn({ err: e.message }, '[mimir-chat] checklist continue detect');
      }
    }

    let messages = hist.concat([{
      role: 'user',
      content: text + attach + docsBlock + checklistNudge
    }]);
    // ── D-580 (WP5): непрочитанные входящие (pending) не теряем ──────────
    // Сообщения, оставшиеся pending после рестарта/закрытия клиента,
    // добавляются первыми в messages этого хода и помечаются delivered.
    if (conversationId) {
      try {
        const inbox = require('../services/mimir-inbox');
        const leftovers = await inbox.drainPending(db, conversationId);
        if (leftovers.length) {
          const block = leftovers.map((s) => String(s.text || '')).filter(Boolean).join('\n');
          if (block) {
            messages.splice(messages.length - 1, 0, {
              role: 'user',
              content: '[Сообщения РП, ожидавшие обработки]:\n' + block
            });
          }
        }
      } catch (_) { /* inbox не валит ход */ }
    }

    // ── Резюме прошлой части диалога ──────────────────────────────────────
    // Резюме — это сжатая память чата: когда сообщений становится много,
    // полная история перестаёт влезать в окно. Читаем до стрима: если колонки
    // `summary` на этом контуре нет (миграция не применена) — работаем без неё.
    let convSummary = '';
    if (conversationId && summaryColumnState !== false) {
      try {
        const sr = await db.query(
          'SELECT summary FROM mimir_conversations WHERE id = $1', [conversationId]
        );
        if (sr.rows[0] && sr.rows[0].summary) convSummary = String(sr.rows[0].summary);
        summaryColumnState = true;
      } catch (e) {
        if (String(e.code || '') === '42703') summaryColumnState = false;
        else request.log.warn({ err: e.message }, '[mimir-chat] summary read');
      }
    }

    // ── Уход клиента НЕ обрывает прогон (дефект 18.11.2026, TDZ D-440) ──
    // Жалоба РП: «написал запрос, вышел из чата, возвращаюсь — ответа нет».
    //
    // Причина: `closed = true` на закрытии SSE, а цикл агента на каждом шаге
    // делал `if (closed) break`. Закрытая модалка или перезагрузка страницы
    // рвала прогон на полуслове, и в БД оставалась пустая строка assistant —
    // `/history` отдавал пустоту.
    //
    // Теперь разделены два понятия:
    //   • `clientGone` — писать в сокет нельзя, но ПРОГОН идёт до конца и
    //     ответ сохраняется в `mimir_messages` (РП прочитает при возврате);
    //   • `cancelled` — явная отмена кнопкой «Отменить анализ», только она
    //     останавливает модель.
    //
    // D-440: clientGone/cancelled ОБЪЯВЛЯЕМ ДО send — иначе первый
    // send({type:'start'}) читает let в TDZ → ReferenceError → каскад
    // «Reply was already sent» / Cannot write headers.
    let clientGone = false;
    let cancelled = false;
    request.raw.on('close', () => { clientGone = true; });

    // hijack: отвечаем сами через raw SSE (как mimir.js / mimir-conductor).
    // Без этого Fastify после writeHead пытается слать второй ответ при ошибке.
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    const send = (obj) => {
      // ── В сокет пишем только пока клиент здесь (18.11.2026) ───────────
      // Если РП закрыл чат, соединение мертво, и запись бросает исключение.
      // Раньше это роняло весь прогон; теперь просто не пишем.
      if (clientGone) return;
      try { reply.raw.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch (_) {}
    };
    // ── D-580 (WP8): события субагентов этой беседы → в тот же SSE ───────
    // Карточка агента в ленте обновляется по событию `subagent`; после F5
    // полные данные берутся через GET /api/mimir-chat/subagent/:id.
    try {
      const subSvc = require('../services/mimir-subagents');
      const unsub = subSvc.subscribe(conversationId, (ev) => {
        try {
          if (ev && ev.type === 'subagent') {
            flowForHistory.push({ kind: 'subagent', id: ev.id, type: ev.subtype || ev.type_of || 'agent', goal: ev.goal || '', status: ev.status });
            persistStepsSoon();
            send(ev);
          }
        } catch (_) {}
      });
      request.raw.on('close', () => { try { unsub(); } catch (_) {} });
      // При отмене хода — отменяем агентов этой беседы.
      request.raw.on('close', () => { if (cancelled) { try { subSvc.cancelAll(conversationId); } catch (_) {} } });
    } catch (_) { /* подписка не критична */ }
    // ── Сохранение мыслей по ходу хода (16.12.2026) ─────────────────────
    // Раньше `metadata.steps` писался ТОЛЬКО в конце хода. При рестарте
    // сервиса (деплой 17:15:09, прогон 439) или обрыве беседа показывала
    // «Мимир отвечает · шаг 3…» без единой мысли: в БД строк-шагов не было.
    // Теперь каждый новый шаг ленты вливается в metadata.steps (дебаунс
    // 800 мс, чтобы не писать на каждый чанк reasoning).
    let stepsSaveTimer = null;
    let stepsDirty = false;
    // ── Лента шагов хода (этап 30.1) ─────────────────────────────────────
    // Объявлена ДО persistStepsSoon: таймер обращается к ней через 800 мс,
    // а раньше объявление стояло ниже — в момент запуска таймера переменная
    // была в temporal dead zone и сыпался ReferenceError (прогон 17.12.2026,
    // живой тест OCR на скане паспорта).
    const flowForHistory = [];
    const turnStartedAt = Date.now();
    const persistStepsSoon = () => {
      if (!conversationId || !assistantMessageId) return;
      stepsDirty = true;
      if (stepsSaveTimer) return;
      stepsSaveTimer = setTimeout(async () => {
        stepsSaveTimer = null;
        if (!stepsDirty || !Array.isArray(flowForHistory) || !flowForHistory.length) return;
        stepsDirty = false;
        try {
          await db.query(
            `UPDATE mimir_messages
                SET metadata = COALESCE(metadata, '{}'::jsonb)
                    || jsonb_build_object('steps', $2::jsonb, 'ms', $3::int, 'partial', true)
              WHERE id = $1`,
            [assistantMessageId,
              JSON.stringify(flowForHistory.slice(0, 200)),
              Math.max(0, Math.round(Date.now() - turnStartedAt))]
          );
        } catch (_) { /* журнал мыслей не должен валить ответ */ }
      }, 800);
      if (stepsSaveTimer.unref) stepsSaveTimer.unref();
    };
    // D-585 (21.12.2026): объявляем ДО ветки research_mode и ДО try:
    //  - `full` — его присваивает research_mode (иначе TDZ: «Cannot access
    //    'full' before initialization» и ресёрч молча уходил в обычный ход);
    //  - `pendingConfirm` — его читает блок памяти в finally (D-580 WP7).
    let full = '';
    let pendingConfirm = null;
    let researchJobId = 0;
    // D-580 (WP5): номер хода в этом SSE-потоке (1 — обычный, 2+ — из очереди).
    let turnNo = 1;
    send({ type: 'start', model: mimirChat.MODEL, conversation_id: conversationId });

    // ── Живой индикатор вместо пустого блока (12.12.2026, вариант А) ────
    // Дефект: модель ушла в англоязычный reasoning, фильтр выбросил его
    // целиком, и РП видел «Думаю… / Готовлю ответ…» — читалось как «стрим
    // пропал». Даже когда мыслей нет вовсе (провайдер молчит), блок должен
    // показывать, что работа идёт, а не пустоту.
    //
    // Пишем ОДНУ реплику через 6 секунд тишины. Дальше не повторяем: иначе
    // лента заполнится одинаковыми «Думаю…», и это будет хуже пустоты.
    let lastOutputAt = Date.now();
    let idleNoteSent = false;
    const idleTimer = setInterval(() => {
      if (clientGone || cancelled || idleNoteSent) return;
      if (Date.now() - lastOutputAt < 6000) return;
      idleNoteSent = true;
      try { send({ type: 'reasoning', text: 'Думаю над задачей…', idle: true }); } catch (_) {}
    }, 2000);
    if (idleTimer.unref) idleTimer.unref();

    // `full`, `pendingConfirm`, `researchJobId`, `turnNo` объявлены выше.
    try {
      const provider = (aiProvider.getProvider && aiProvider.getProvider()) || 'openai';
      const provName = provider === 'anthropic' ? 'anthropic' : 'openai';

      // ── ШАГ 1. Сжатие контекста ────────────────────────────────────────
      // Считаем не «на глаз», а тем же счётчиком, что и бюджет: иначе
      // порог срабатывания разъедется с реальным расходом на 20–30 %.
      //
      // ── Реальный msgsSinceCompact вместо 99 (15.12.2026) ────────────
      // Было захардкожено `msgsSinceCompact: 99` — «прошло много сообщений»,
      // поэтому кулдаун (4 сообщения) не срабатывал НИКОГДА, и бесплатные
      // шаги маскировки выполнялись каждый ход. Модель считает по факту:
      // сколько сообщений появилось после `summary_upto_message_id`.
      let msgsSinceCompact = Number(mimirChat.MAX_HISTORY) || 24;
      try {
        if (conversationId) {
          const sr = await db.query(
            `SELECT summary_upto_message_id FROM mimir_conversations WHERE id = $1`,
            [conversationId]
          );
          const upto = Number(sr.rows[0] && sr.rows[0].summary_upto_message_id) || 0;
          const cnt = await db.query(
            `SELECT count(*)::int AS n FROM mimir_messages
              WHERE conversation_id = $1 AND id > $2`,
            [conversationId, upto]
          );
          msgsSinceCompact = Number(cnt.rows[0] && cnt.rows[0].n) || 0;
        }
      } catch (_) { /* нет колонки/таблицы — оставляем консервативный счётчик */ }

      const usageTokens = budget.countTokens(system)
        + messages.reduce((s, m) => s + budget.countTokens(String(m.content || '')), 0);
      let compacted = {
        messages, summary: convSummary, didCompact: false, didSummarize: false, savedTokens: 0
      };
      try {
        compacted = await budget.compactIfNeeded({
          system,
          summary: convSummary,
          messages,
          usage: { tokens: usageTokens, msgsSinceCompact },
          // Провайдер — строкой ('openai'): compactIfNeeded передаёт его в
          // aiProvider.complete(), который ждёт имя, а не модуль.
          provider: provName
        });
      } catch (e) {
        // Сжатие — оптимизация, а не условие ответа. Не удалось — идём
        // с полной историей: дороже по токенам, но факты не потеряны.
        request.log.warn({ err: e.message }, '[mimir-chat] compact failed');
      }
      // Осиротевшие tool-результаты после среза — провайдер их отвергнет.
      messages = dropLeadingToolMessages(compacted.messages);
      // ── Плашку показываем только при реальном резюме (15.12.2026) ──────
      // `didCompact` включает маскировку старых tool-выходов и обрезку — это
      // бесплатные шаги, память диалога они не сжимают. Фронт рисовал
      // «Контекст сжат, сэкономлено ~24 тыс. токенов» на КАЖДОМ сообщении
      // (при `compact_count = 0` у всех 77 бесед резюме не собиралось ни разу).
      if (compacted.didSummarize) {
        send({ type: 'compacted', saved: compacted.savedTokens });
      }
      // ── Резюме обязано попасть в промпт ────────────────────────────────
      // compactIfNeeded отдаёт summary ОТДЕЛЬНО, оставляя в messages только
      // последние 8 реплик. Если резюме не подставить в промпт, весь смысл
      // сжатия пропадает: история выброшена, а память о ней не передана.
      // Ставим его в system, а не отдельным сообщением: Anthropic не терпит
      // role='system' внутри messages, а через system проходит у обоих.
      const summaryText = typeof compacted.summary === 'string' ? compacted.summary.trim() : '';
      const systemForModel = summaryText
        ? system + '\n\n' + budget.SUMMARY_MARKER + '\n' + summaryText
        : system;
      // Резюме храним между запросами: без этого следующий ход снова
      // притащит полную историю и сжатие оплачивалось бы каждый раз.
      // Колонки `summary` может не быть (миграция не применена) — тогда
      // пишем предупреждение ОДИН раз за жизнь процесса и больше не шумим.
      if (compacted.didSummarize && summaryText && conversationId && summaryColumnState !== false) {
        try {
          // `summary_upto_message_id` и `compact_count` заполняем здесь же
          // (15.12.2026): без первого счётчик «сколько сообщений с прошлого
          // резюме» всегда считался бы от нуля, без второго колонка оставалась
          // мёртвой (проверено: 0 из 77 бесед).
          await db.query(
            `UPDATE mimir_conversations
                SET summary = $2,
                    summary_upto_message_id = COALESCE(
                      (SELECT max(id) FROM mimir_messages WHERE conversation_id = $1),
                      summary_upto_message_id),
                    compact_count = COALESCE(compact_count, 0) + 1,
                    updated_at = NOW()
              WHERE id = $1`,
            [conversationId, compacted.summary]
          );
          summaryColumnState = true;
        } catch (e) {
          // 42703 = undefined_column: именно этот случай и ожидаем на
          // контуре без миграции. Всё остальное — настоящая ошибка БД.
          if (String(e.code || '') === '42703') {
            summaryColumnState = false;
            request.log.warn('[mimir-chat] в mimir_conversations нет колонки summary — '
              + 'резюме живёт только внутри запроса (нужна миграция)');
          } else {
            request.log.warn({ err: e.message }, '[mimir-chat] summary save');
          }
        }
      }

      // ── ШАГ 2. Набор инструментов ──────────────────────────────────────
      // web_search доступен всегда: модель сама решает, нужны ли внешние
      // данные. Права не обходит — только чтение.
      const tools = agentTools.getToolDefinitions();

      const baseStreamOpts = {
        // systemForModel, а не system: в него уже вклеено резюме прошлой
        // части диалога. Без этого сжатая история исчезла бы из промпта.
        system: systemForModel,
        maxTokens: 32000,
        temperature: 0.3,
        model: mimirChat.MODEL,
        // ── Reasoning ВСЕГДА включён (дефект 17.11.2026) ─────────────────
        // Раньше он включался только с пилюлей «Поиск», и в обычном чате блок
        // «Думал N секунд» показывал пустоту: РП кликал и не видел мыслей.
        // Требование РП: «нажимаю на думал — не вижу его мыслей». Теперь
        // рассуждение идёт всегда, провайдер отдаёт его первым (~1,1 с), и
        // блок живёт: печатается рассуждение, дописываются шаги.
        //
        // ── Глубина обдумывания: effort=max (17.12.2026) ─────────────────
        // Заказчик: «Мимир отвечает первое, что попалось, а Cursor думает».
        // RouterAI поддерживает `reasoning.effort` (low/medium/high/max):
        // замер на проде — на сложном вопросе max дал ~5,7 тыс. токенов
        // рассуждения против 620 у одного `enabled:true`. Поэтому включаем
        // максимальный уровень. Бюджет ответа поднят до 32k: при малом
        // max_tokens max-рассуждение съедает весь бюджет и content пустой
        // (замер: 4000 токенов → contentLen=0).
        reasoning: {
          enabled: true,
          effort: process.env.MIMIR_REASONING_EFFORT || 'max'
        },
        // Чат — интерактив (15.12.2026): получает слот AI_SEMAPHORE раньше
        // фонового OCR. Иначе ответ РП ждал, пока разбирается паспорт.
        priority: 'interactive'
      };

      let reasoningText = '';
      const searchQueries = [];
      const searchSources = [];
      // pendingConfirm объявлен выше try (виден в finally) — здесь только сброс.
      pendingConfirm = null;
      // Режим подтверждений пользователя (этап 29): читаем один раз на ход.
      // `null` — ещё не читали; `always|write_only|never` — фактический режим.
      let confirmMode = null;
      // ── Лента шагов хода (этап 30.1) ─────────────────────────────────────
      // Копим то же, что видит РП в чате: реплики мыслей и строки действий.
      // Уйдёт в mimir_messages.metadata.steps, чтобы после выхода из чата и
      // F5 работа была видна, а не только финальный ответ.
      // `flowForHistory` и `turnStartedAt` объявлены выше (до persistStepsSoon).
      let sayBuf = '';
      // Последняя отправленная фраза: не даём отправить её повторно, когда
      // соседние куски потока складываются в тот же текст.
      let saySent = '';
      // Начался ли видимый ответ (первый delta). Нужен, чтобы перед первой
      // буквой ответа сбросить накопленные мысли: иначе они прилетали в ленту
      // ПОСЛЕ ответа (жалоба «до ответа не вижу рассуждений, а после вижу»).
      let answerStarted = false;

      /** Сбросить накопленный текст мыслей в ленту целой фразой. */
      const flushSay = (all) => {
        const buf = String(sayBuf || '');
        sayBuf = '';
        let t = buf.trim();
        if (!t) return;

        // ── Режем ТОЛЬКО по границе слова (02.12.2026) ────────────────────
        // Из живого лога: РП читал «Собра ть», «фай л», «рабо чей», «речие в
        // данных», «tenders иЛучше». Причина — фраза обрывалась посреди
        // слова или склеивалась через уже существующий пробел.
        //
        // Поэтому при обычном сбросе отдаём всё ДО последнего пробела, а
        // хвост оставляем в буфере — он доскажется следующим куском. Слово
        // никогда не рвётся. В конце хода (`all`) отдаём всё: переносить
        // уже некуда.
        // ── Хвост переносим ТОЛЬКО у незаконченной фразы (02.12.2026) ────
        // Буфер закончился на точке/вопросе — слово точно дописано, резать
        // нечего. Иначе получалось «Нужно посчитать… Использую» + отдельно
        // «query_data.», то есть фраза рвалась на целое слово.
        const endsSentence = /[.!?…]\s*$/.test(buf.trim());
        if (!all && !endsSentence) {
          const m = buf.match(/\s+\S*$/);          // последний пробел + хвост
          if (m && m.index > 0) {
            const head = buf.slice(0, m.index);
            sayBuf = buf.slice(m.index);            // хвост остаётся
            t = head.trim();
          }
        }
        if (!t) return;

        // ── Короткий обрывок — копим дальше (02.12.2026) ──────────────────
        // Из живого лога: РП читал отдельными репликами «Сначала», «схема?»,
        // «Дать», «коротко.» — модель пишет переносами строк. Такой
        // «телеграф» хуже обычного текста, поэтому короткий кусок
        // возвращаем в буфер и склеиваем со следующим.
        //
        // ВАЖНО: это единственное место, где длина влияет на склейку. Саму
        // фразу режем только по концу предложения (`shouldFlushSay`), иначе
        // получались обрывы посреди фразы: «Это разрешённая тема («что ты
        // умеешь», «как» — и хвост «пользоваться»).» отдельной репликой.
        if (!all && t.length < SAY_MIN_FRASE) {
          sayBuf = t + sayBuf;
          return;
        }

        // ── В ленту уходит русская фраза; если её нет — мысль на любом
        // языке (17.12.2026: заказчик просил не терять рассуждения даже
        // на английском). fallback=true рисует строку приглушённо.
        let clean = russianOnly(t);
        let fallback = false;
        if (clean) clean = dropMetaSegments(clean);
        if (!clean) {
          clean = reasoningFallback(t);
          fallback = !!clean;
        }
        if (!clean) return;
        if (clean === saySent) return;
        saySent = clean;
        flowForHistory.push({ kind: 'say', text: clean.slice(0, 2000), fallback });
        send({ type: 'reasoning', text: clean, fallback });
        persistStepsSoon();
      };

      /**
       * Пора ли отдать накопленное как реплику.
       *
       * Границы: конец предложения, перенос строки или достаточно длинный
       * кусок. Порог по длине нужен для слитного текста без точек — иначе
       * фраза копится до конца хода и лента молчит, что и выглядело как
       * «стрим пропал».
       *
       * @param {string} buf
       * @returns {boolean}
       */
      const shouldFlushSay = (buf) => {
        const s = String(buf || '');
        const t = s.trim();
        if (!t) return false;
        // ── Граница реплики — только конец предложения (02.12.2026) ───────
        // Из живого лога: РП читал обрывки посреди фразы —
        // «Это разрешённая тема («что ты умеешь», «как» / «пользоваться»).»,
        // «Итого: тендеров 159 записей (без удалённых» / «Хм, Работы 56…».
        // Причина — сброс по счётчику символов: фраза резалась там, где
        // набралось N знаков, а не там, где кончилась мысль.
        //
        // Теперь реплика заканчивается на точке, вопросе, восклицании или
        // переносе строки. Пока мысль не закончена — она в буфере, и РП
        // видит её целиком одним блоком. Длинный слитный текст без точек
        // (DeepSeek так тоже умеет) страхует предохранитель по длине.
        if (/[.!?…]\s*$/.test(t)) return true;
        if (/\n\s*$/.test(s)) return true;
        // Предохранитель: очень длинный слитный текст режем по границе слова.
        if (t.length >= SAY_FLUSH_CHARS) return true;
        return false;
      };
      // Файлы, отданные инструментами за этот ход. Пишутся в историю
      // сообщения, чтобы после перезагрузки страницы карточки остались
      // на месте (иначе РП видит текст без файла и идёт искать «там»).
      const filesForHistory = [];
      // Визуальные блоки (пакет D): таблицы/графики/гант из JSON инструмента.
      // SSE `artifact` + metadata.blocks — отдельно от карточек файлов.
      const blocksForHistory = [];
      let answered = false;
      // ── Регламент «проверь за собой, потом ответ» (16.12.2026) ─────────
      // Заказчик: «что пока он сам не проверит, что всё записано и сделано
      // и смотрел там, где нужно, он пользователю не даёт ответ».
      //
      // Промпт уже требует проверять, но модель забывает. Здесь — жёсткий
      // гейт в коде: если в ходе был write (кроме отправки наружу/удаления,
      // где проверять нечего), а чтения-проверки ПОСЛЕ него не было — не
      // отдаём финальный текст РП, а возвращаем модели шаг с требованием
      // проверить. Если и после этого нет проверки — честно предупреждаем
      // РП в ответе, что запись не подтверждена.
      const verifyGate = require('../services/mimir-verify-gate');
      const VERIFY_READ_TOOLS = verifyGate.VERIFY_READ_TOOLS;
      // Write, для которых read-back уже встроен в crm_call (строка
      // «[проверка: ...]») — это тоже проверка, отдельный вызов не нужен.
      const SELF_VERIFIED_WRITES = verifyGate.SELF_VERIFIED_WRITES;
      let wroteInTurn = null;       // имя последнего write за ход
      let verifiedAfterWrite = false; // была ли проверка/read-back ПОСЛЕ него
      let verifyNudgeSent = false;  // уже просили проверить один раз
      const isVerifyRead = (tool) => VERIFY_READ_TOOLS.has(tool);
      // ── L3: отчёт до записи (18.12.2026) ─────────────────────────────
      // Живой прогон: модель ушла в confirm patch_positions и отдала РП
      // одну строку «Уровень: L3…» вместо разбора. Теперь на L3 write-
      // инструменты блокируются до research_finish/отчёта; модель получает
      // служебный отказ и обязана закончить текстом.
      let l3Finished = false;
      let l3StatusNudged = false;
      let l3FinishNudged = false;

      // Сквозной бюджет base64 на изображения за весь ход. Иначе несколько
      // `read_file mode=pages` подряд дают суммарно больше лимита запроса,
      // и он падает уже после «страницы переданы».
      let visionBudget = VISION_MAX_BASE64_MB * 1024 * 1024;

      // ── ШАГ 3. Агентский цикл ──────────────────────────────────────────
      // Один проход стрима — это ответ «из головы». Реальная работа по тендеру
      // требует документов, ДВ, сметы и табеля, поэтому модель просит
      // инструмент, получает выжимку и продолжает.
      //
      // ── Два предохранителя (15.12.2026) ──────────────────────────────
      //   1. Лимит итераций 12 (было 20): каждая итерация платная, а на
      //      проде ходы по 700+ секунд всё равно упирались в потолок.
      //   2. Дедлайн хода 180 с: если инструменты «не кончаются», цикл
      //      прерывается и запускается принудительный финал без инструментов.
      //      РП получает ответ по собранным данным вместо ожидания тишины.
      //   3. Дедуп повторов: третий вызов того же инструмента с теми же
      //      аргументами не выполняется — возвращается «уже вызывал».
      //      Реальный дефект: `find_in_document` 37 раз в одном ходе,
      //      `query_data` 22 раза.
      const toolCallsSeen = new Map();   // `${tool}|${md5(args)}` → count
      // Результаты уже выполненных в ходе чтений — для повтора без
      // повторного OCR/чтения (17.12.2026, см. ниже).
      const toolResultsSeen = new Map(); // `${tool}|${md5(args)}` → resultStr
      // ── L3: авто-закрытие пунктов чек-листа по факту вызова (18.12.2026) ──
      // Живой прогон 2272: 66 шагов, research_note один раз, 5 из 7 пунктов
      // так и не закрыты — модель «забывала» отмечать. Теперь сервер сам
      // закрывает пункт, когда реально вызван инструмент из его домена.
      let l3AutoClosed = false;
      const L3_DOMAIN = {
        docs: /^(list_documents|read_file|search_files|find_in_document)$/,
        saga: /^(get_customer|get_history|query_data)$/,
        calcs: /^(get_analysis|get_smeta|expert_norms|run_analysis)$/,
        works: /^(get_work|get_fot|get_timesheet|get_invoices|get_acts)$/,
        drive: /^(list_shared_drive)$/,
        market: /^(search_market|compare_prices|search_products|get_stock)$/,
        verdict: /^(research_finish)$/,
      };
      // L3 поднимает лимиты; L1 остаётся на базовых (classifyLevel + limitsForLevel).
      let turnDeadline = Date.now() + turnBudgetMs;
      send({ type: 'phase', stage: 'level', level: taskLevel, iterations: turnIterations, ms: turnBudgetMs });
      // ── L3: бюджет поисковых вызовов (18.12.2026) ───────────────────────
      // Живой прогон 2272: 18× list_shared_drive + 11× search_market при
      // 59 шагах — поиск съел половину хода. Общий счётчик поисковых
      // инструментов; после лимита — одно служебное «хватит искать».
      let searchCalls = 0;
      let searchBudgetNudged = false;
      let timeWarned = false;
      const SEARCH_BUDGET_L3 = parseInt(process.env.MIMIR_SEARCH_BUDGET_L3 || '14', 10);
      // ── D-580 (WP2-2.7): единый TurnBudget хода ──────────────────────────
      // Факты недели: ход 55 вызовов / 24,8 мин; дедлайн продлевался после
      // каждого долгого инструмента (+90 с) без лимита; SEARCH_BUDGET_L3
      // считал только 4 поисковых инструмента. Теперь общие счётчики:
      //   totalToolCalls  — максимум вызовов инструментов за ход;
      //   totalResultChars — суммарный объём результатов в контексте;
      //   extension budget — не больше 2 продлений дедлайна;
      //   turnHardDeadline — жёсткий потолок startedAt + budgetMs + 120 с.
      // На 100% бюджета — стоп необязательных инструментов (кроме
      // research_finish/verify_card_write/send_file).
      let TOTAL_TOOL_CALLS_CAP = parseInt(process.env.MIMIR_TOTAL_TOOL_CALLS || String(levelLimits.toolCallsCap), 10);
      let TOTAL_RESULT_CHARS_CAP = parseInt(process.env.MIMIR_TOTAL_RESULT_CHARS || String(levelLimits.resultCharsCap), 10);
      const MAX_DEADLINE_EXTENSIONS = parseInt(process.env.MIMIR_DEADLINE_EXTENSIONS || '2', 10);
      let turnHardDeadline = turnStartedAt + turnBudgetMs + 120000;
      const escalateToL3IfNeeded = async (toolName) => {
        if (taskLevel === 'L3') return;
        if (toolName !== 'research_plan' && toolName !== 'research_note') return;
        taskLevel = 'L3';
        const l3lim = researchSvc.limitsForLevel('L3');
        turnIterations = l3lim.iterations;
        turnBudgetMs = l3lim.budgetMs;
        turnDeadline = Math.max(turnDeadline, turnStartedAt + turnBudgetMs);
        turnHardDeadline = Math.max(turnHardDeadline, turnStartedAt + turnBudgetMs + 120000);
        TOTAL_TOOL_CALLS_CAP = parseInt(process.env.MIMIR_TOTAL_TOOL_CALLS || '70', 10);
        TOTAL_RESULT_CHARS_CAP = parseInt(process.env.MIMIR_TOTAL_RESULT_CHARS || '1800000', 10);
        if (traceId) {
          try { await tracesSvc.touchTrace(db, traceId, { level: taskLevel }); } catch (_) {}
        }
        send({ type: 'phase', stage: 'level', level: taskLevel, iterations: turnIterations, ms: turnBudgetMs });
        if (conversationId) {
          try {
            if (!researchState || !Array.isArray(researchState.checklist) || !researchState.checklist.length) {
              researchState = await researchSvc.ensurePlan(db, conversationId, {
                level: 'L3',
                goal: String(text || '').replace(/\s+/g, ' ').slice(0, 400),
                objectKey: researchObjectKey,
                fresh: !researchSameTopic,
              }, { objectKey: researchObjectKey });
            }
          } catch (_) { /* план не критичен для хода */ }
        }
      };
      let totalToolCalls = 0;
      let totalResultChars = 0;
      let deadlineExtensions = 0;
      let budgetStopNudged = false;
      let l1BudgetEscalated = false;
      let turnIterationsUsed = 0;
      const ESSENTIAL_TOOLS = new Set(['research_finish', 'verify_card_write', 'send_file', 'research_note', 'research_status']);
      // Выгрузка / продолжение — цель хода файл: сборщики файла не блокируем бюджетом.
      const fileOutputTask = taskKind === 'export' || taskKind === 'continue';
      if (fileOutputTask) {
        ESSENTIAL_TOOLS.add('export_query_xlsx');
        ESSENTIAL_TOOLS.add('write_agent_file');
        ESSENTIAL_TOOLS.add('make_report_any');
      }
      for (let iter = 0; iter < turnIterations; iter++) {
        turnIterationsUsed = iter + 1;
        if (cancelled) break;
        // ── D-580 (WP5): Steer — сообщение РП во время хода вклинивается
        //    в текущий ход на следующем шаге (как Cursor). Несколько — одним
        //    блоком. Сообщение помечается delivered и уходит в SSE `inbox`.
        if (conversationId) {
          try {
            const inbox = require('../services/mimir-inbox');
            const steers = await inbox.pendingSteer(db, conversationId);
            if (steers.length) {
              const block = steers.map((s) => String(s.text || '')).filter(Boolean).join('\n');
              for (const s of steers) await inbox.markDelivered(db, s.id);
              if (block) {
                messages.push({
                  role: 'user',
                  content: '[Сообщение РП во время работы — учти в текущем ответе]:\n' + block
                });
              }
              for (const s of steers) {
                send({ type: 'inbox', id: s.id, mode: 'steer', status: 'delivered', text: String(s.text || '').slice(0, 2000) });
              }
            }
          } catch (_) { /* inbox не валит ход */ }
        }
        if (Date.now() > turnDeadline) {
          // Дедлайн: дальше только финал без инструментов (см. ниже).
          send({ type: 'phase', stage: 'deadline', ms: turnBudgetMs });
          request.log.warn(
            { iter, ms: Date.now() - turnStartedAt, level: taskLevel },
            '[mimir-chat] дедлайн хода — принудительный финал'
          );
          break;
        }
        // ── L3: предупреждение по ВРЕМЕНИ за 20 % до дедлайна ────────────
        // 2272 (18.12.2026): 720 с истекли на 27-м шаге, модель не успела
        // research_finish и отчёт оборвался. Теперь за ~4 мин до конца
        // (для 1200 с — за 240 с) одно служебное сообщение «сворачивайся».
        if (taskLevel === 'L3' && !timeWarned) {
          const elapsed = Date.now() - turnStartedAt;
          const budget = Math.max(1, turnDeadline - turnStartedAt);
          if (elapsed >= budget * 0.8) {
            timeWarned = true;
            const leftSec = Math.max(1, Math.round((turnDeadline - Date.now()) / 1000));
            send({ type: 'phase', stage: 'time_budget', left_sec: leftSec });
            messages.push({
              role: 'user',
              content: '[СЛУЖЕБНО] Прошло ' + Math.round(elapsed / 1000) + ' с из '
                + Math.round(budget / 1000) + ' с бюджета L3. Осталось ~' + leftSec + ' с. '
                + 'Завершай: закрой оставшиеся пункты одним research_note, вызови research_status '
                + 'и research_finish и напиши РП полный отчёт. Новые поиски/чтения не начинай.'
            });
          }
        }
        // ── L3: предупреждения за 5 и 2 шага, затем стоп-сигнал ──────────
        // Живой прогон 2272: лимит шагов кончился на search_market, и
        // research_finish/status не успели. Теперь за 5 шагов — мягкое
        // предупреждение, за 2 — жёсткий разворот к финалу.
        if (taskLevel === 'L3') {
          const left = turnIterations - iter;
          const warnAt = Math.max(6, turnIterations - 5);
          const stopAt = Math.max(4, turnIterations - 2);
          if (iter === warnAt) {
            send({ type: 'phase', stage: 'budget', left });
            messages.push({
              role: 'user',
              content: '[СЛУЖЕБНО] Осталось ' + left + ' шагов до лимита L3. '
                + 'Сверни поиски: закрой оставшиеся пункты чек-листа одним research_note, '
                + 'вызови research_status и research_finish, затем пиши РП полный отчёт. '
                + 'Новые направления не начинай — только то, что критично для вердикта.'
            });
          } else if (iter === stopAt) {
            send({ type: 'phase', stage: 'wrapping', left });
            messages.push({
              role: 'user',
              content: '[СЛУЖЕБНО] Осталось ' + left + ' шага до лимита L3. '
                + 'ЗАКАНЧИВАЙ: research_note (что успел) → research_status → research_finish → '
                + 'полный текстовый отчёт РП. Инструменты поиска/чтения больше не вызывай.'
            });
          }
          // Бюджет поисков: после 14 поисковых вызовов — «хватит искать».
          if (!searchBudgetNudged && searchCalls >= SEARCH_BUDGET_L3) {
            searchBudgetNudged = true;
            send({ type: 'phase', stage: 'search_budget', used: searchCalls });
            messages.push({
              role: 'user',
              content: '[СЛУЖЕБНО] Сделано ' + searchCalls + ' поисковых вызовов — достаточно. '
                + 'Новые поиски по общей папке/рынку не начинай. Используй уже найденное: '
                + 'закрой оставшиеся пункты чек-листа одним research_note, вызови research_status '
                + 'и research_finish и пиши РП полный отчёт. Если чего-то нет — так и скажи в отчёте.'
            });
          }
        }

        // Номер шага в журнале: 1-based, чтобы ноль означал «ещё не начали».
        // Обновление идёт ДО запроса к модели — при падении в провайдере
        // будет видно, на какой итерации прогон умер.
        await touchChatRun(db, request.log, runId, { step: iter + 1 });

        const stream = await aiProvider.stream(Object.assign({}, baseStreamOpts, {
          messages, tools
        }));
        // Каждая итерация — свой ответ: мысли, накопленные в этой итерации,
        // должны быть сброшены ДО первой буквы её текста (17.12.2026).
        answerStarted = false;
        let calls = null;
        let textOut = '';
        // D-580 (WP2-2.6): текст текущей итерации — до конца стрима не знаем,
        // нарация это (с tool_calls) или финальный ответ РП.
        let iterText = '';
        for await (const chunk of aiProvider.parseStream(stream, provName)) {
          if (cancelled) break;
          if (chunk.type === 'reasoning' && chunk.content) {
            // Мысль пришла — блок «Думаю» не пуст, сторож тишины не нужен.
            lastOutputAt = Date.now();
            reasoningText += chunk.content;
            sayBuf += chunk.content;
            // ── Реплики формирует СЕРВЕР (02.12.2026) ────────────────────
            // ДЕФЕКТ живого лога: сервер слал сырые куски reasoning, клиент
            // пытался склеить их сам и вставлял пробел на границе чанка.
            // Граница часто проходит ПОСРЕДИ слова — РП видел «Собра ть»,
            // «фай л», «рабо чей». Плюс без точек DeepSeek всё сливалось в
            // одно «облако мыслей», которое заказчик и назвал пропажей стрима.
            //
            // Теперь границу решает сервер: копим в `sayBuf` и отдаём в SSE
            // ЦЕЛУЮ фразу — по концу предложения или по достижении длины.
            // Клиенту остаётся нарисовать готовую реплику, склеивать нечего.
            if (shouldFlushSay(sayBuf)) flushSay();
          } else if (chunk.type === 'text' && chunk.content) {
            // ── D-580 (WP2-2.6): нарация vs финальный ответ ──────────────
            // Раньше текст КАЖДОЙ итерации шёл в `full` и в delta — мысли с
            // tool_calls склеивались с финальным ответом (≥12 сообщений в 8+
            // беседах). Теперь текст итерации, где есть tool_calls, уходит
            // в блок «Думаю» (narration/say) и НЕ попадает в `full`/delta;
            // в `full` и delta пишется только финальная итерация. Поскольку
            // до прихода tool_calls неясно, финальная ли итерация, текст
            // буферизуем до конца стрима итерации.
            lastOutputAt = Date.now();
            iterText += chunk.content;
          } else if (chunk.type === 'tool_calls' && Array.isArray(chunk.toolCalls)) {
            calls = chunk.toolCalls;
          }
        }
        if (cancelled) break;
        // ── D-580 (WP2-2.6): развести нарацию и финал после итерации ──────
        // Итерация с tool_calls — её текст это НАРАЦИЯ (в «Думаю»/say), он
        // не попадает в `full`/delta. Финальная итерация — её текст станет
        // ответом РП, но сначала проходит verify-гейт: до решения гейта
        // `delta`/`full` НЕ обновляем (буферизация, как требует план).
        let pendingFinal = '';
        if (calls && calls.length) {
          const narr = String(iterText || '').replace(/\s+/g, ' ').trim();
          if (narr && narr !== saySent) {
            flowForHistory.push({ kind: 'say', text: narr.slice(0, 2000), fallback: true });
            send({ type: 'say', text: narr.slice(0, 4000) });
            persistStepsSoon();
          }
          iterText = '';
          textOut = '';
        } else {
          pendingFinal = String(iterText || '');
          iterText = '';
          textOut = pendingFinal;
        }
        if (!calls || !calls.length) {
          // D-580 (WP5): Steer мог прийти во время последнего стрима — перед
          // финальным ответом проверяем ещё раз и вклиниваем в тот же ход.
          if (conversationId && !cancelled) {
            try {
              const inbox = require('../services/mimir-inbox');
              const steers = await inbox.pendingSteer(db, conversationId);
              if (steers.length) {
                const block = steers.map((s) => String(s.text || '')).filter(Boolean).join('\n');
                for (const s of steers) await inbox.markDelivered(db, s.id);
                if (block) messages.push({ role: 'user', content: '[Сообщение РП во время работы — учти в текущем ответе]:\n' + block });
                for (const s of steers) send({ type: 'inbox', id: s.id, mode: 'steer', status: 'delivered', text: String(s.text || '').slice(0, 2000) });
                pendingFinal = '';
                textOut = '';
                continue;
              }
            } catch (_) { /* inbox не валит ход */ }
          }
          // ── Гейт регламента (16.12.2026; вынесен в mimir-verify-gate.js,
          //    D-580 WP2-2.6): write без проверки → один нудж; L3 без
          //    research_finish → нудж на отчёт. Текст итерации до решения
          //    гейта в delta/full не уходит (буферизация pendingFinal).
          const gate = verifyGate.decideAfterTurn({
            wroteInTurn,
            verifiedAfterWrite,
            verifyNudgeSent,
            now: Date.now(),
            deadline: turnDeadline,
            taskLevel,
            l3Finished,
            l3FinishNudged,
          });
          if (gate.action === 'continue') {
            if (gate.nudge === 'verify') verifyNudgeSent = true;
            if (gate.nudge === 'l3') l3FinishNudged = true;
            messages.push({ role: 'assistant', content: textOut || null });
            messages.push({ role: 'user', content: gate.message });
            textOut = '';
            pendingFinal = '';
            continue;
          }
          // Гейт пройден — отдаём финальный текст РП (delta + full).
          if (pendingFinal) {
            if (!answerStarted) { answerStarted = true; flushSay(true); }
            full += pendingFinal;
            send({ type: 'delta', text: pendingFinal });
          }
          // ── D-580 (WP5): очередь — следующим ходом в том же SSE ───────
          // Если РП поставил сообщения «в очередь», закрываем текущий ответ
          // (done more:true), сбрасываем состояние хода и продолжаем тем же
          // потоком: start turn:N+1 → новый assistant-пузырь.
          let queued = [];
          if (conversationId && !cancelled) {
            try {
              const inbox = require('../services/mimir-inbox');
              queued = await inbox.pendingQueue(db, conversationId);
            } catch (_) { queued = []; }
          }
          if (queued.length) {
            const qBlock = queued.map((s) => String(s.text || '')).filter(Boolean).join('\n');
            for (const s of queued) {
              try { await inbox.markDelivered(db, s.id); } catch (_) {}
              send({ type: 'inbox', id: s.id, mode: 'queue', status: 'delivered', text: String(s.text || '').slice(0, 2000) });
            }
            turnNo += 1;
            send({ type: 'done', text: full, chars: full.length, more: true, queued_from: queued[0].id });
            // Новый assistant-пузырь для следующего хода (история не теряется).
            assistantMessageId = 0;
            try {
              const insA2 = await db.query(
                `INSERT INTO mimir_messages (conversation_id, role, content, created_at)
                 VALUES ($1,'assistant','',NOW()) RETURNING id`, [conversationId]
              );
              assistantMessageId = Number(insA2.rows[0] && insA2.rows[0].id) || 0;
            } catch (_) {}
            // Сброс per-turn состояния.
            full = '';
            flowForHistory.length = 0;
            filesForHistory.length = 0;
            blocksForHistory.length = 0;
            wroteInTurn = null; verifiedAfterWrite = false; verifyNudgeSent = false;
            l3Finished = false; l3StatusNudged = false; l3FinishNudged = false;
            reasoningText = ''; answerStarted = false; saySent = ''; sayBuf = '';
            pendingFinal = '';
            // Продлеваем дедлайн/итерации для нового хода (в рамках hard deadline).
            turnDeadline = Math.min(turnHardDeadline, Math.max(turnDeadline, Date.now() + turnBudgetMs));
            if (qBlock) {
              messages.push({ role: 'user', content: qBlock });
              // Сбрасываем длинную историю: оставляем только свежий вопрос
              // (контекст предыдущего ответа уже в messages — сохраняем).
            }
            send({ type: 'start', turn: turnNo, queued_from: queued[0].id, conversation_id: conversationId });
            queued = [];
            continue;
          }
          answered = true;
          break;
        }

        // Ассистентское сообщение с вызовами — часть протокола: без него
        // провайдер отвергнет парные role='tool' и ответ прилетит 400.
        messages.push({ role: 'assistant', content: textOut || null, tool_calls: calls });

        for (const tc of calls) {
          if (cancelled) break;
          const name = tc.function && tc.function.name;
          let args = {};
          try {
            args = typeof tc.function?.arguments === 'string'
              ? JSON.parse(tc.function.arguments || '{}')
              : (tc.function?.arguments || {});
          } catch (_) { args = {}; }

          // ── D-580 (WP2-2.7): общий TurnBudget — счётчики и жёсткий стоп ──
          totalToolCalls++;
          const toolBudgetHit = totalToolCalls > TOTAL_TOOL_CALLS_CAP
            || totalResultChars > TOTAL_RESULT_CHARS_CAP
            || Date.now() > turnHardDeadline;
          if (toolBudgetHit && !ESSENTIAL_TOOLS.has(name)) {
            // ── L1 исчерпал 14 вызовов, а работа не закончена ─────────────
            // Корень дефекта 25.12.2026: любой многошаговый запрос (не только
            // выгрузка) классифицировался как L1 и молча обрывался на 14-м
            // вызове. Вместо тупика один раз поднимаем бюджет до L2 —
            // «короткий факт» за 14 вызовов не решается, значит задача сложнее.
            if (taskLevel === 'L1' && !l1BudgetEscalated && Date.now() <= turnHardDeadline
                && totalToolCalls > TOTAL_TOOL_CALLS_CAP) {
              l1BudgetEscalated = true;
              taskLevel = 'L2';
              const l2lim = researchSvc.limitsForTask('L2', 'normal');
              turnIterations = Math.max(turnIterations, l2lim.iterations);
              turnBudgetMs = Math.max(turnBudgetMs, l2lim.budgetMs);
              turnDeadline = Math.max(turnDeadline, Date.now() + l2lim.budgetMs);
              turnHardDeadline = Math.max(turnHardDeadline, turnStartedAt + turnBudgetMs + 120000);
              TOTAL_TOOL_CALLS_CAP = Math.max(TOTAL_TOOL_CALLS_CAP, l2lim.toolCallsCap);
              TOTAL_RESULT_CHARS_CAP = Math.max(TOTAL_RESULT_CHARS_CAP, l2lim.resultCharsCap);
              if (traceId) {
                try { await tracesSvc.touchTrace(db, traceId, { level: taskLevel }); } catch (_) {}
              }
              send({ type: 'phase', stage: 'level', level: taskLevel, iterations: turnIterations, ms: turnBudgetMs });
              request.log.info({ iter, calls: totalToolCalls }, '[mimir-chat] L1 исчерпал бюджет — поднят до L2');
            } else {
            if (!budgetStopNudged) {
              budgetStopNudged = true;
              send({ type: 'phase', stage: 'tool_budget', calls: totalToolCalls, chars: totalResultChars });
            }
            const stopMsg = fileOutputTask
              ? 'нельзя: бюджет хода исчерпан (' + totalToolCalls + ' вызовов, '
                + Math.round(totalResultChars / 1000) + ' тыс. символов). '
                + 'Собери файл тем, что уже нашёл: export_query_xlsx(sql=…) или write_agent_file(rows=…), '
                + 'затем коротко ответь РП.'
              : 'нельзя: бюджет хода исчерпан (' + totalToolCalls + ' вызовов, '
                + Math.round(totalResultChars / 1000) + ' тыс. символов). '
                + 'Новые инструменты не вызывай — закрой исследование (research_note → research_status → '
                + 'research_finish) и напиши РП ответ по собранным данным.';
            messages.push({ role: 'tool', tool_call_id: tc.id, content: capToolResult(stopMsg) });
            send({ type: 'tool', name, status: 'done', chars: stopMsg.length, blocked: 'turn_budget' });
            try {
              traceToolCalls = await tracesSvc.appendToolCall(db, traceId, {
                name, ok: false, ms: 0, argsBrief: JSON.stringify(args || {}).slice(0, 180),
                resultChars: stopMsg.length, error: 'blocked: turn budget',
              }, traceToolCalls);
            } catch (_) {}
            continue;
            }
          }

          // ── Запись: остановиться и спросить РП ────────────────────────
          // Модель не меняет деньги, смету и письма сама (D-175, D-304).
          // Показываем карточку и выходим — продолжение будет в /confirm.
          //
          // Исключение — нереализованные write-инструменты (F-3, 18.11.2026):
          // по ним нет конвейера, и карточка «Применить» была бы обманом.
          // Отвечаем модели честным отказом, чтобы она пересказала РП
          // «сделайте вручную в карточке», и продолжаем цикл.
          if (agentTools.isWriteCall(name, args)
            && !agentTools.NOT_IMPLEMENTED_WRITE_TOOLS.has(name)) {
            // ── L3: запись только после отчёта (18.12.2026) ──────────────
            // Выгрузка файла — не изменение данных: на L3-выгрузке её не блокируем.
            const exportOutputTool = fileOutputTask
              && (name === 'export_query_xlsx' || name === 'write_agent_file' || name === 'make_report_any');
            if (taskLevel === 'L3' && !l3Finished && !exportOutputTool) {
              const blockMsg = 'нельзя: на L3 запись «' + name + '» запрещена до окончания разбора. '
                + 'Сначала закрой чек-лист (research_note), вызови research_status, '
                + 'research_finish с вердиктом и напиши РП полный отчёт текстом. '
                + 'Правку опиши в отчёте — РП решит, применять ли её.';
              messages.push({ role: 'tool', tool_call_id: tc.id, content: capToolResult(blockMsg) });
              send({ type: 'tool', name, status: 'done', chars: blockMsg.length, blocked: 'l3_report_first' });
              try {
                traceToolCalls = await tracesSvc.appendToolCall(db, traceId, {
                  name, ok: false, ms: 0, argsBrief: JSON.stringify(args || {}).slice(0, 180),
                  resultChars: blockMsg.length, error: 'blocked: l3 report first',
                }, traceToolCalls);
              } catch (_) {}
              continue;
            }
            // ── Личный режим подтверждений (01.12.2026, этап 29) ──────────
            // always     — спрашиваем всё (по умолчанию);
            // write_only — только удаление и отправку наружу;
            // never      — не спрашиваем ничего.
            // Режим читаем ОДИН раз на ход: он не меняется в середине ответа.
            if (!confirmMode) {
              const cm = require('../services/mimir-confirm-mode');
              confirmMode = await cm.getMode(db, request.user && request.user.id);
            }
            const cmSvc = require('../services/mimir-confirm-mode');
            if (!cmSvc.needsConfirm(confirmMode, name, true)) {
              // Режим разрешает без карточки: исполняем сразу и продолжаем
              // цикл как после подтверждения. Запись в журнал обязательна —
              // человек должен видеть, что действие прошло без вопроса.
              try {
                const direct = await agentTools.executeTool(db, request.user, name, args, {
                  fastify, token: authTokenFromReq(request), conversationId,
                  contextRef: (ctx && ctx.chain) ? {
                    session_uid: ctx.chain.session_uid || null,
                    tender_id: ctx.chain.tender_id || null,
                    pre_tender_id: ctx.chain.pre_tender_id || null,
                    work_id: ctx.chain.work_id || null
                  } : null
                });
                // ── ДЕФЕКТ 02.12.2026: использовался `resultStr`, который ──
                // объявлен НИЖЕ в этой же области (`const resultStr`), а мы
                // находимся в temporal dead zone. В живом логе это дало
                // «Ошибка: Cannot access 'resultStr' before initialization»:
                // любой инструмент в режиме «без подтверждения» падал.
                // Своё имя — своя область, никакой зависимости от порядка.
                const directStr = String(direct == null ? '' : direct);
                const arts = mimirArtifacts.extractArtifacts(name, directStr);
                for (const art of arts) {
                  try { send({ type: 'file', file: art }); } catch (_) {}
                  filesForHistory.push(art);
                }
                // Пакет D: таблица/график из JSON (preview_calc, diff, …).
                try {
                  const blks = mimirArtifacts.extractBlocks(name, directStr);
                  for (const blk of blks) {
                    try { send({ type: 'artifact', artifact: blk }); } catch (_) {}
                    blocksForHistory.push(blk);
                  }
                } catch (_) { /* блок не критичен */ }
                request.log.info(
                  { tool: name, mode: confirmMode },
                  '[mimir-chat] действие выполнено без подтверждения (режим пользователя)'
                );
                // Регламент: запись была — проверка после неё обязательна.
                // crm_call/close_analysis делают read-back сами (в directStr
                // придёт «[проверка: ...]» или «ВНИМАНИЕ: ... не подтвердила»).
                if (isVerifyRead(name)) {
                  if (wroteInTurn) verifiedAfterWrite = true;
                } else if (!SELF_VERIFIED_WRITES.has(name)) {
                  wroteInTurn = name;
                  verifiedAfterWrite = false;
                }
                // ── TDZ fix (пакет F / run #293): historyLines не существует.
                // Результат должен уйти в messages — иначе модель не видит tool
                // и ReferenceError рвал режим «без подтверждения».
                messages.push({
                  role: 'tool',
                  tool_call_id: tc.id,
                  // Бюджет по токенам с маркером (15.12.2026): молчаливый
                  // обрез на 8000 скрывал от модели, что данные урезаны.
                  content: capToolResult(directStr)
                });
                send({ type: 'tool', name, status: 'done', chars: directStr.length });
                continue;
              } catch (e) {
                // Та же причина: `resultStr` здесь недоступен (объявлен ниже).
                const errStr = 'не удалось: ' + (e && e.message ? e.message : 'ошибка');
                messages.push({
                  role: 'tool',
                  tool_call_id: tc.id,
                  content: capToolResult(errStr)
                });
                send({ type: 'tool', name, status: 'error', chars: errStr.length });
                continue;
              }
            }
            prunePendingConfirms();
            const id = 'c' + Date.now() + Math.random().toString(36).slice(2, 8);
            pendingConfirm = { id, tool: name, args, tcId: tc.id };
            // Человеческое описание действия считаем ОДИН раз: оно уходит и
            // в событие, и (для старого кэша фронта) в строку details.
            const detail = confirmDetails(name, args);
            PENDING_CONFIRMS.set(id, {
              tool: name,
              args,
              conversationId,
              userId: Number(request.user.id) || null,
              // ── Для продолжения цикла (этап 0м) ──────────────────────────
              // `callId` нужен, чтобы после подтверждения положить результат
              // парным `role:'tool'` — без него провайдер отвечает 400.
              callId: tc.id || null,
              ref: { tender_id: ref.tender_id, pre_tender_id: ref.pre_tender_id, work_id: ref.work_id },
              at: Date.now()
            });
            send({
              type: 'confirm',
              id,
              tool: name,
              title: confirmTitle(name),
              // Человеческое описание вместо сырого JSON: РП видит «Объём →
              // 4 000 труб», а не `{"patch":{"объём":4000,"единица":"tubes"}}`.
              // Плюс ушла обрезка на 300 символах, которая рвала фразу.
              summary: detail.summary,
              lines: detail.lines,
              // details оставлен строкой для обратной совместимости со
              // старым кэшем фронта — собран из тех же строк, без JSON.
              details: [detail.summary].concat(
                detail.lines.map((l) => l.k + ': ' + l.v)
              ).join('\n').slice(0, 600),
              actions: confirmActions(name)
            });
            // В журнале фиксируем ожидание: если РП не нажмёт кнопку и
            // процесс перезапустится, будет видно, ЧТО именно ждало решения.
            await touchChatRun(db, request.log, runId, {
              status: 'awaiting_confirm',
              pendingTool: name,
              pendingArgs: args,
              pendingConfirmId: id
            });
            break;
          }

          const isSearch = name === 'web_search';
          if (isSearch) {
            const q = String(args && (args.query || args.q) || '').trim();
            if (q) {
              searchQueries.push(q);
              // phase — старый контракт блока «Прочитал N страниц»: фронт
              // рисует по нему шаги поиска, поэтому событие сохраняем.
              send({ type: 'phase', stage: 'search', query: q });
            }
          }

          // ── Дедуп повторов одного вызова (15.12.2026) ────────────────
          // Реальный дефект: `find_in_document` 37 раз в одном ходе,
          // `query_data` 22 раза — модель перебирала одно и то же и не
          // переходила к ответу. С третьего раза инструмент НЕ выполняется:
          // возвращаем «уже вызывал, данные те же», чтобы она собрала ответ
          // по уже полученному, а не жгла шаги.
          // ── L3: после исчерпания бюджета поисков — не выполняем новые ──
          // Считаем только реальные поисковые вызовы (не research_* и не
          // чтение файла по уже найденному пути).
          const isSearchTool = /^(search_market|search_products|list_shared_drive|web_search)$/.test(String(name || ''));
          if (isSearchTool) searchCalls += 1;
          if (taskLevel === 'L3' && isSearchTool && searchCalls > SEARCH_BUDGET_L3 + 6) {
            const stopMsg = 'Поиск остановлен: исчерпан бюджет поисковых вызовов на L3 ('
              + searchCalls + '). Используй уже найденные данные и заканчивай отчёт: '
              + 'research_note → research_status → research_finish → текст РП.';
            messages.push({ role: 'tool', tool_call_id: tc.id, content: stopMsg });
            send({ type: 'tool', name, status: 'done', chars: 0, dedup: true });
            continue;
          }
          let repeatKey = '';
          try {
            // ── Дедуп по смыслу, а не по точным аргументам (18.12.2026) ──
            // Живой прогон: модель звала search_market «уголь», «активированный
            // уголь», «уголь активированный», list_shared_drive «канализац» и
            // «канализации» — точный md5 различал их, и поиск шёл заново.
            // Нормализуем: для поисковых инструментов — только запрос (нижний
            // регистр, без кавычек/пунктуации, слова отсортированы); для
            // остальных — как было.
            let normArgs = args || {};
            if (/^(search_market|search_products|list_shared_drive|search_files|web_search)$/.test(String(name || ''))) {
              const q = String((args && (args.query || args.q)) || '').toLowerCase()
                .replace(/[«»"'`.,;:!?()]/g, ' ')
                .split(/\s+/).filter((w) => w.length >= 3)
                .map((w) => w.replace(/(ами|ями|ого|его|ых|их|ов|ей|ам|ям|ах|ях|ы|и|а|я|у|ю|е|о|ь)$/, ''))
                .sort();
              normArgs = {
                q: Array.from(new Set(q)).join(' '),
                path: String((args && args.path) || '').toLowerCase(),
                availability: String((args && args.availability) || ''),
                kind: String((args && args.kind) || ''),
              };
            }
            const digest = require('crypto')
              .createHash('md5')
              .update(JSON.stringify(normArgs))
              .digest('hex');
            repeatKey = name + '|' + digest;
          } catch (_) { repeatKey = ''; }
          if (repeatKey) {
            const seen = (toolCallsSeen.get(repeatKey) || 0) + 1;
            toolCallsSeen.set(repeatKey, seen);
            if (seen >= TOOL_REPEAT_LIMIT) {
              const dupMsg = 'Этот вызов (' + name + ' с тем же смыслом запроса) уже '
                + 'выполнялся ' + (seen - 1) + ' раз(а) и дал тот же результат. '
                + 'Повторять бессмысленно: либо используй полученные данные для ответа, '
                + 'либо измени аргументы (offset, limit, другой документ/запрос). '
                + 'Если для чтения нужен остаток файла — read_file с offset.';
              messages.push({ role: 'tool', tool_call_id: tc.id, content: dupMsg });
              send({ type: 'tool', name, status: 'done', chars: 0, dedup: true });
              request.log.info(
                { tool: name, seen, iter },
                '[mimir-chat] повтор вызова отклонён (дедуп)'
              );
              continue;
            }
          }

          // ── ПРАВКА 17.12.2026 (живой тест OCR на скане паспорта) ─────────
          // Скан без текстового слоя (15 стр.) распознавался ~110 с, после
          // чего модель дважды вызвала read_file на ТОТ ЖЕ файл (второй раз
          // «на всякий случай»): 140 с + 140 с = 280 с, 3-минутный бюджет
          // хода (проверяется между шагами) истёк — и Мимир не успел
          // вызвать send_file: «Файл в чат не отправлен».
          //
          // Лечение: если ИМЕННО ТАКОЙ вызов уже успешно выполнен в этом ходе
          // и результат вернулся без «не удалось», повтор не исполняем —
          // отдаём прежний результат из памяти. Скан читается один раз,
          // бюджет остаётся на отправку. Дедуп-счётчик выше ловит только
          // 3-й повтор; это — первый повтор дорогого чтения.
          let cachedRepeat = null;
          // Ключ повтора чтения — по ФАЙЛУ (путь/имя) и offset, а не по всему
          // JSON аргументов: модель повторно зовёт read_file с чуть другими
          // полями (source/name), и точный md5 не совпадал. 17.12.2026.
          const readKey = (name === 'read_file' || name === 'list_shared_drive')
            ? name + '|' + String(
              (args && (args.path || args.name || args.id || args.query || '')) || ''
            ) + '|' + String((args && args.offset) || 0) + '|' + String((args && args.mode) || 'text')
            : '';
          if (readKey) {
            const prev = toolResultsSeen.get(readKey);
            if (prev != null && prev.length > 40 && !/^не удалось/.test(prev)) {
              cachedRepeat = prev;
            }
          }
          if (cachedRepeat != null) {
            request.log.info({ tool: name, iter }, '[mimir-chat] повторное чтение — отдан кэш хода');
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: capToolResult(cachedRepeat)
                + '\n[этот же файл уже прочитан в этом ходе — используй данные выше, не читай заново]'
            });
            send({ type: 'tool', name, status: 'done', chars: cachedRepeat.length, cached: true });
            // L3: закрытие исследования должно отмечаться и при кэше
            if (name === 'research_finish') l3Finished = true;
            continue;
          }

          // Перед действием закрываем накопленную фразу-реплику: иначе в
          // ленте действие окажется до мысли, которая к нему привела.
          // БЕЗ принудительного режима: если последнее слово недописано, оно
          // уйдёт в буфер и доскажется после действия. Порядок в ленте от
          // этого чуть смещается, зато РП не читает «схему для» отдельной
          // строкой. Рвать слово хуже, чем сдвинуть одну фразу.
          flushSay();
          flowForHistory.push({ kind: 'act', tool: name, status: 'running', text: name });
          send({ type: 'tool', name, status: 'running' });
          persistStepsSoon();
          let result;
          const toolStartedAt = Date.now();
          try {
            // conversationId — для каталога файлов беседы (search_files):
            // модель не должна знать/подставлять его сама, роут передаёт
            // проверенное значение.
            //
            // onProgress — живой прогресс долгого чтения (OCR скана: «стр. N
            // из M»). Событие `progress` уходит в ленту сразу, не дожидаясь
            // конца инструмента (17.12.2026).
            let lastProgressAt = 0;
            result = await agentTools.executeTool(db, request.user, name, args || {},
              {
                fastify, token: authTokenFromReq(request), conversationId,
                // D-580: доверенный контекст цепочки — серверный фолбэк
                // session_uid для write-инструментов, когда модель его забыла.
                contextRef: (ctx && ctx.chain) ? {
                  session_uid: ctx.chain.session_uid || null,
                  tender_id: ctx.chain.tender_id || null,
                  pre_tender_id: ctx.chain.pre_tender_id || null,
                  work_id: ctx.chain.work_id || null,
                  objectKey: researchObjectKey
                } : (chain ? {
                  session_uid: chain.session_uid || null,
                  tender_id: chain.tender_id || null,
                  pre_tender_id: chain.pre_tender_id || null,
                  work_id: chain.work_id || null,
                  objectKey: researchObjectKey
                } : null),
                onProgress: (p) => {
                  const now = Date.now();
                  const stage = String((p && p.stage) || '');
                  // Не чаще раза в 0.7 с (батч идёт 15–25 с, но на быстрых
                  // файлах событий могло быть много).
                  if (stage !== 'done' && now - lastProgressAt < 700) return;
                  lastProgressAt = now;
                  const done = Number(p && p.done) || 0;
                  const total = Number(p && p.total) || 0;
                  if (!total) return;
                  send({
                    type: 'progress',
                    tool: name,
                    stage: stage || 'page',
                    done,
                    total,
                    page: Number(p && p.page) || done,
                    name: String((p && p.name) || '').slice(0, 120),
                    text: stage === 'render'
                      ? 'Готовлю скан к распознаванию (' + total + ' стр.)'
                      : 'Распознаю скан: стр. ' + done + ' из ' + total
                  });
                }
              });
          } catch (e) {
            // Причина — в текст: пустой результат модель примет за
            // «данных нет» и сочинит цифру.
            result = 'не удалось: ' + (e && e.message ? e.message : 'неизвестная ошибка');
          }
          const resultStr = String(result == null ? '' : result);
          if (name === 'research_finish' && !/^не удалось/.test(resultStr)) {
            l3Finished = true;
          }
          if ((name === 'research_plan' || name === 'research_note') && !/^не удалось/.test(resultStr)) {
            try { await escalateToL3IfNeeded(name); } catch (_) {}
          }
          if (name === 'start_research' && !/^не удалось/.test(resultStr)) {
            try {
              const rj = JSON.parse(resultStr);
              if (rj && rj.ok && rj.job_id) {
                researchJobId = Number(rj.job_id) || 0;
                send({
                  type: 'research_job',
                  job_id: rj.job_id,
                  status: rj.status || 'queued',
                  phase: rj.phase || 'queued',
                  topic: String((args && args.topic) || text || '').slice(0, 200),
                  time_budget_sec: rj.time_budget_sec,
                  max_sources: rj.max_sources,
                });
              }
            } catch (_) { /* не JSON — карточка не критична */ }
          }
          // D-580 (WP7): инструмент remember сохранил факт — отдаём в ленту
          // событие `memory` (строка «Запомнил: …» с кнопками править/удалить).
          if (name === 'remember' && !/^не удалось/.test(resultStr)) {
            try {
              const rj = JSON.parse(resultStr);
              if (rj && rj.ok) send({ type: 'memory', action: 'saved', id: rj.id, text: rj.message || '', duplicate: !!rj.duplicate });
            } catch (_) { /* не JSON — не критично */ }
          }
          // ── L3: сервер сам отмечает пункт чек-листа по факту вызова ─────
          // Только когда инструмент отработал без ошибки. Пометка «done» +
          // короткий note; модель может уточнить своим research_note.
          if (taskLevel === 'L3' && !/^не удалось/.test(resultStr)) {
            const itemId = Object.keys(L3_DOMAIN).find((k) => L3_DOMAIN[k].test(String(name || '')));
            if (itemId) {
              try {
                // D-580 (WP2-2.2): авто-закрытие помечается evidence.auto=true
                // с именем инструмента и заметкой «проверено вызовом <tool>» —
                // «7/7» больше не значит лишь «вызван инструмент».
                researchState = await researchSvc.markChecklist(db, conversationId, itemId, {
                  done: true,
                  auto: true,
                  evidence: { tool: String(name || ''), at: new Date().toISOString(), auto: true },
                  note: 'проверено вызовом ' + String(name || ''),
                }, { objectKey: researchObjectKey });
                l3AutoClosed = true;
              } catch (_) {}
            }
          }
          // ── Долгий инструмент не съедает бюджет хода (17.12.2026) ──────
          // OCR скана на 15 страниц идёт ~110 с. Раньше дедлайн хода (180 с
          // от старта) после такого чтения уже истёк — модель не успевала
          // вызвать send_file и отвечала «файл не отправлен». Теперь после
          // инструмента дольше 30 с ходу гарантируется ещё минимум 90 с
          // на оставшиеся шаги (отправка файла, ответ).
          const toolMs = Date.now() - toolStartedAt;
          totalResultChars += resultStr.length;
          // D-580 (WP2-2.7): продление дедлайна ограничено (не больше
          // MAX_DEADLINE_EXTENSIONS раз) и никогда не выходит за hard deadline.
          if (toolMs > 30000 && deadlineExtensions < MAX_DEADLINE_EXTENSIONS) {
            deadlineExtensions++;
            const next = Math.min(turnHardDeadline, Math.max(turnDeadline, Date.now() + 90000));
            turnDeadline = next;
          }
          // Трасса + SSE конспекта исследования
          try {
            const argsBrief = JSON.stringify(args || {}).slice(0, 180);
            const toolOk = !/^не удалось/.test(resultStr)
              && !/requires_confirm/.test(resultStr);
            traceToolCalls = await tracesSvc.appendToolCall(db, traceId, {
              name,
              ok: toolOk,
              ms: toolMs,
              argsBrief,
              resultChars: resultStr.length,
              error: toolOk ? undefined : resultStr.slice(0, 200),
            }, traceToolCalls);
            if (/^research_/.test(String(name || '')) || l3AutoClosed) {
              let rs = null;
              try { rs = await researchSvc.loadState(db, conversationId, { objectKey: researchObjectKey }); } catch (_) {}
              if (rs) {
                await tracesSvc.touchTrace(db, traceId, {
                  checklist: rs.checklist,
                  notes: rs.notes,
                  findings: rs.findings,
                });
                l3AutoClosed = false;
                const doneN = (rs.checklist || []).filter((x) => x && x.done).length;
                const totalN = (rs.checklist || []).length;
                send({
                  type: 'research',
                  tool: name,
                  level: taskLevel,
                  status: rs.status,
                  checklist_done: doneN,
                  checklist_total: totalN,
                  notes: (rs.notes || []).length,
                  checklist: (rs.checklist || []).map((x) => ({
                    id: x.id, title: x.title, done: !!x.done, skipped: !!x.skipped,
                  })),
                  last_note: (rs.notes || []).length
                    ? String((rs.notes[rs.notes.length - 1] || {}).text || '').slice(0, 300)
                    : '',
                  text: 'Конспект анализа: пункт ' + doneN + ' из ' + totalN,
                });
              } else {
                send({ type: 'research', tool: name, level: taskLevel, text: 'Конспект анализа' });
              }
            }
          } catch (_) { /* трасса не валит ход */ }
          // Запоминаем результат чтения — повтор в этом ходе отдаём из
          // памяти, без повторного OCR (17.12.2026). Ключ — по файлу+offset.
          if (readKey) {
            toolResultsSeen.set(readKey, resultStr);
          }
          // ── Учёт регламента «запись → проверка» (16.12.2026) ──────────
          // Сначала учёт «проверяющего» чтения: если мы уже писали в этом
          // ходе, любое чтение подтверждающего набора закрывает требование.
          //
          // ── ДЕФЕКТ 17.12.2026: чтение через crm_call считалось записью ──
          // `crm_call` умеет и GET, и POST. Ветка ниже ставила wroteInTurn
          // для ЛЮБОГО crm_call без строки «[проверка: ...]» — а её у GET
          // не бывает. В итоге после обычного поиска по складу гейт регламента
          // слал модели «[СЛУЖЕБНО] ты выполнил изменение crm_call, но не
          // проверил», и РП получал служебную отписку «записи не было» вместо
          // ответа. Теперь пишущим считается только crm_call с write-действием.
          if (isVerifyRead(name)) {
            if (wroteInTurn) verifiedAfterWrite = true;
          } else if (name === 'crm_call') {
            const crmIsWrite = agentTools.isWriteCall(name, args);
            if (crmIsWrite) {
              // write-вызов crm_call проверяет себя сам read-back'ом:
              // успех несёт «[проверка: ...]», провал — «ВНИМАНИЕ: ...».
              const selfVerified = /\[проверка:/.test(resultStr);
              if (selfVerified) {
                if (wroteInTurn) verifiedAfterWrite = true;
              } else {
                wroteInTurn = name;
                verifiedAfterWrite = false;
              }
            }
            // чтение через crm_call записью не является — регламент не трогаем
          } else if (name === 'close_analysis') {
            const selfVerified = /\[проверка:/.test(resultStr);
            if (selfVerified) {
              if (wroteInTurn) verifiedAfterWrite = true;
            } else {
              wroteInTurn = name;
              verifiedAfterWrite = false;
            }
          } else if (agentTools.isWriteCall(name, args)) {
            wroteInTurn = name;
            verifiedAfterWrite = false;
          }
          // Событие «готово» отправляем ПОСЛЕ разбора результата: у страниц
          // PDF в нём есть число переданных изображений, и фронт может
          // показать «передано N страниц» вместо «8000 символов».

          if (isSearch) {
            const urls = resultStr.match(/https?:\/\/[^\s)\]"'<>]+/g) || [];
            for (const u of urls) if (searchSources.length < 12) searchSources.push(u);
            send({
              type: 'phase',
              stage: 'found',
              queries: searchQueries.length,
              sources: searchSources.slice(0, 8)
            });
          }

          // ── Vision: страницы PDF передаём КАРТИНКАМИ (F-2, 18.11.2026) ──
          // Раньше здесь стоял один `slice(0, 8000)` на любой результат.
          // Для `read_file mode=pages` это означало смерть vision: base64
          // страницы ≈200–500 КБ, и от JSON с картинками оставалась первая
          // тысяча символов заголовка — модель «видела» только имя файла.
          //
          // Теперь страницы разбираются и уходят отдельным user-сообщением
          // блоками `image_url` (формат, который понимает `aiProvider`).
          // В tool-сообщении остаётся короткая сводка: протокол требует,
          // чтобы на каждый `tool_call_id` был ответ, но ответ не обязан
          // тащить байты.
          const isPagesRequest = name === 'read_file' && /"mode"\s*:\s*"pages"/.test(resultStr);
          const vision = extractPagesForVision(name, resultStr, visionBudget);
          if (vision) {
            visionBudget -= vision.used;
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: JSON.stringify({
                pages: vision.pages.length,
                note: 'Страницы переданы как изображения выше'
                  + (vision.dropped ? '. Не переданы: ' + vision.dropped + ' (лимит объёма)' : '')
              })
            });
            messages.push({
              role: 'user',
              content: [{ type: 'text', text: vision.caption }].concat(vision.blocks)
            });
            send({ type: 'tool', name, status: 'done', chars: resultStr.length, pages: vision.pages.length });
            continue;
          }
          // Страницы запрошены, но не переданы (бюджет исчерпан или страница
          // одна больше лимита): сказать модели «страницы переданы» нельзя —
          // их нет. И обрезанный JSON тоже нельзя: в нём base64 без картинки,
          // и модель примет мусор за данные. Честный отказ.
          if (isPagesRequest) {
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: 'не удалось: изображения страниц не переданы — '
                + 'исчерпан лимит ' + VISION_MAX_BASE64_MB + ' МБ base64 на этот ход '
                + 'или страница больше лимита. Запроси read_file mode=text '
                + 'либо меньшее число страниц.'
            });
            send({ type: 'tool', name, status: 'done', chars: 0, pages: 0 });
            continue;
          }

          // ── Бюджет по токенам, а не 8000 символов (15.12.2026) ──────
          // Было `resultStr.slice(0, 8000)` БЕЗ маркера: модель получала
          // обрывок и не знала об этом. Замер: read_file отдавал максимум
          // 3021 символ, документ в 500 000 — 0,6 %.
          //
          // Теперь лимит задаётся в токенах (иначе русский текст и JSON
          // считаются по-разному), и когда он превышен — явный маркер с
          // адресом продолжения: тот же инструмент с offset или read_file.
          const toolBody = capToolResult(resultStr);
          messages.push({ role: 'tool', tool_call_id: tc.id, content: toolBody });
          send({ type: 'tool', name, status: 'done', chars: resultStr.length });
          // Лента: закрываем строку действия и подписываем результат.
          for (let fi = flowForHistory.length - 1; fi >= 0; fi -= 1) {
            const f = flowForHistory[fi];
            if (f && f.kind === 'act' && f.tool === name && f.status === 'running') {
              f.status = 'done';
              f.chars = resultStr.length;
              break;
            }
          }

          // ── Чек-лист вариантов (этап 30): вопрос карточкой ────────────
          // Модель спросила «какой метод расчёта» через `ask_options`. Отдаём
          // структуру отдельным событием и ЗАВЕРШАЕМ ход: ответ РП придёт
          // следующим сообщением, и незачем гонять модель вхолостую.
          if (name === 'ask_options') {
            let qp = null;
            try { qp = JSON.parse(resultStr); } catch (_) { qp = null; }
            if (qp && qp.ok && qp.kind === 'question' && Array.isArray(qp.options)) {
              flushSay();
              send({
                type: 'question',
                question: qp.question,
                options: qp.options,
                allow_custom: qp.allow_custom !== false
              });
              // В историю — тот же вопрос узлом ленты: после F5 карточка
              // восстановится из `metadata.steps`, а не пропадёт.
              //
              // ── Состояние «отвечено» тоже сохраняем (15.12.2026) ──────
              // За 72 часа на проде было 2 карточки ask_options и НОЛЬ
              // отвеченных: ответ РП в steps не писался, поэтому после F5
              // карточка снова выглядела невыбранной, а РП думал, что клик
              // потерян. Поля `answered/answer` пишутся при ответе (см.
              // блок checklistNudge выше) и восстанавливаются вместе со
              // steps.
              flowForHistory.push({
                kind: 'question',
                question: qp.question,
                options: qp.options,
                allow_custom: qp.allow_custom !== false,
                answered: false,
                answer: ''
              });
              answered = true;
              break;
            }
          }

          // ── Готовый файл — отдельным событием ───────────────────────────
          // Раньше фронт угадывал карточку по трём маркерам в тексте, и
          // make_excel / make_report / make_report_any / write_agent_file
          // проходили мимо: файл создан, а РП его не видел и слышал
          // «сохранил в карточку». Теперь решение принимает сервер.
          try {
            const arts = mimirArtifacts.extractArtifacts(name, resultStr);
            // Остаток дневного лимита картинок передаём вместе с файлом:
            // фронт гасит кнопку, когда он нулевой, и РП не жмёт впустую.
            let imgLeft = null;
            if (name === 'generate_image') {
              try {
                const jr = JSON.parse(String(resultStr));
                if (jr && jr.left_today != null) imgLeft = Number(jr.left_today);
              } catch (_) { /* не JSON — остаток неизвестен */ }
            }
            for (const art of arts) {
              send({ type: 'file', file: imgLeft != null ? Object.assign({}, art, { left_today: imgLeft }) : art });
              filesForHistory.push(art);
            }
            // Пакет D: rich-блоки рядом с файлами (таблица what-if / diff).
            try {
              const blks = mimirArtifacts.extractBlocks(name, resultStr);
              for (const blk of blks) {
                send({ type: 'artifact', artifact: blk });
                blocksForHistory.push(blk);
              }
            } catch (e2) {
              /* D-560r (13.12.2026, линт `no-undef`): здесь стоял `logger`, а
                 он объявлен только внутри `resumeStaleRuns` (строка 1646) —
                 в этой области его нет. Каждый сбой разбора rich-блоков
                 бросал `ReferenceError` в `catch`, то есть ошибка терялась
                 молча, а в логе не было ни строки о причине. */
              request.log.warn('[mimir-chat] blocks(' + name + '): ' + (e2 && e2.message));
            }
          } catch (e) {
            request.log.warn('[mimir-chat] artifacts(' + name + '): ' + (e && e.message));
          }
        }
        // `closed` больше не существует: прогон не прерывается закрытием
        // модалки (D-432). Остаток старой проверки давал ReferenceError на
        // первом же круге инструментов — фоновый ответ не доходил никогда.
        // Прерываем по confirm ИЛИ по ask_options (answered): иначе модель
        // делала ещё виток «жду выбор» и ход не останавливался как в Cursor.
        if (pendingConfirm || answered) break;
      }

      // ── ШАГ 4. Принудительный финал ───────────────────────────────────
      // Итерации кончились, а модель всё просит инструменты: просим ответить
      // по уже собранному и ЗАПРЕЩАЕМ вызовы. Иначе РП останется с потоком
      // reasoning и без ответа.
      if (!pendingConfirm && !cancelled && !answered) {
        try {
          // ── Финал при исчерпании шагов/времени (18.12.2026) ───────────
          // Раньше просто «Лимит шагов исчерпан»: модель выдавала короткую
          // отписку, а чек-лист оставался незакрытым. Теперь в финал идёт
          // ЧЕК-ЛИСТ (что закрыто/нет), заметки и требование: полный отчёт
          // РП + явно назвать пробелы. Никаких инструментов.
          let finChecklist = '';
          try {
            const rsFin = await researchSvc.loadState(db, conversationId, { objectKey: researchObjectKey });
            if (rsFin && taskLevel === 'L3') {
              finChecklist = '\n\nСостояние исследования:\n' + researchSvc.formatStatusText(rsFin);
            }
          } catch (_) {}
          const finReason = Date.now() > turnDeadline
            ? 'Бюджет времени хода исчерпан'
            : 'Лимит шагов исчерпан';
          const finMessages = messages.concat([{
            role: 'user',
            content: finReason + '. Ответь по уже собранным данным, БЕЗ вызова инструментов. '
              + (taskLevel === 'L3'
                ? 'Напиши РП полный развёрнутый отчёт: документы и объёмы, сага заказчика, '
                  + 'просчёты, техника/парк, риски, что не проверено, вердикт '
                  + '(проходим / не проходим / нужна маржа X%). Явно перечисли, какие пункты '
                  + 'чек-листа не закрыты и почему. Не отвечай одной строкой.'
                : 'Если данных не хватило — прямо скажи, чего именно.')
              + finChecklist
          }]);
          const fin = await aiProvider.stream(Object.assign({}, baseStreamOpts, {
            messages: finMessages
          }));
          for await (const chunk of aiProvider.parseStream(fin, provName)) {
            if (cancelled) break;
            if (chunk.type === 'reasoning' && chunk.content) {
              reasoningText += chunk.content;
              // Та же схема, что в основном проходе: копим и отдаём целую
              // фразу. Раньше здесь шёл сырой чанк, и лента рвала слова.
              sayBuf += chunk.content;
              if (shouldFlushSay(sayBuf)) flushSay();
            } else if (chunk.type === 'text' && chunk.content) {
              full += chunk.content;
              send({ type: 'delta', text: chunk.content });
            }
          }
        } catch (e) {
          request.log.warn({ err: e.message }, '[mimir-chat] final pass failed');
        }
      }

      // ── Предупреждения о данных (В3, 18.11.2026) ───────────────────────
      // Модель помечает находки строкой «⚑ ВНИМАНИЕ: …». Вырезаем их из тела
      // ответа и отдаём отдельным событием `concern` ДО `done`: фронт рисует
      // жёлтую плашку в ленте, а в тексте ответа маркеров не остаётся.
      // В историю (saveText ниже) уходит уже очищенный текст: иначе при
      // перечитывании чата плашка дублировалась бы как обычная строка.
      const analyzed = extractConcerns(full);
      // Убираем технические отписки («служебная проверка», перечни GET /api,
      // «ничего не записано») — РП видит ответ по делу, а не отчёт о вызовах.
      analyzed.text = stripTechNoise(analyzed.text);
      // Дубли имён документов сервер видит сам — это находка без модели:
      // «два документа с одинаковым именем — возможно дубль». Считаем всегда,
      // независимо от того, поставила ли модель свои маркеры.
      let concerns = analyzed.concerns.slice();
      try {
        if (ctx && Array.isArray(ctx.docs) && ctx.docs.length) {
          const byName = {};
          ctx.docs.forEach((d) => {
            const k = String(d.original_name || '').trim().toLowerCase();
            if (k) byName[k] = (byName[k] || 0) + 1;
          });
          Object.keys(byName).forEach((k) => {
            if (byName[k] < 2) return;
            const nm = String(ctx.docs.filter(
              (d) => String(d.original_name || '').trim().toLowerCase() === k
            )[0].original_name || k);
            if (!concerns.some((c) => c.toLowerCase().indexOf(k) !== -1)) {
              concerns.push('«' + nm + '» встречается ' + byName[k]
                + ' раза — возможно дубль документа');
            }
          });
        }
      } catch (e) {
        request.log.warn({ err: e.message }, '[mimir-chat] concern duplicates');
      }
      if (analyzed.concerns.length) full = analyzed.text;
      else if (analyzed.text && analyzed.text !== full) full = analyzed.text;
      // ── Регламент не выполнен (16.12.2026) ─────────────────────────────
      // Модель сделала запись, ей напомнили проверить, но она так и не
      // проверила. Не отдаём «готово» без слова правды: жёлтая плашка
      // «Замечание по данным» прямо говорит РП перепроверить результат.
      const hadQ = Array.isArray(flowForHistory)
        && flowForHistory.some((f) => f && f.kind === 'question');
      if (wroteInTurn && !verifiedAfterWrite && !pendingConfirm && !hadQ) {
        concerns.push('Запись «' + String(wroteInTurn).slice(0, 60)
          + '» выполнена, но Мимир не подтвердил её проверкой — '
          + 'перепроверьте результат в карточке.');
      }
      // D-580 (WP2-2.3): арифметика ответа — только явные равенства и
      // итоговые строки таблиц; при расхождении ≥1 копейки — concern с
      // пересчётом (текст ответа не переписываем).
      try {
        for (const ac of verifyAnswerArithmetic(full)) {
          if (!concerns.includes(ac)) concerns.push(ac);
        }
      } catch (e) {
        request.log.warn({ err: e.message }, '[mimir-chat] verifyAnswerArithmetic');
      }
      if (concerns.length) concerns.forEach((c) => send({ type: 'concern', text: c }));

      send({
        type: 'done',
        text: full,
        chars: full.length,
        concerns,
        reasoning_chars: reasoningText.length,
        search_queries: searchQueries.length,
        sources: searchSources.slice(0, 8),
        pending_confirm: pendingConfirm ? pendingConfirm.id : null,
        research_job_id: researchJobId || undefined
      });

      // ── Финал журнала прогона (F-5) ────────────────────────────────────
      // `awaiting_confirm` уже записан в момент карточки — второй раз статус
      // не перебиваем, иначе пропадёт pending_tool, по которому восстанавливаются.
      // ask_options → awaiting_user: следующий /message продолжит план.
      const hadQuestion = Array.isArray(flowForHistory)
        && flowForHistory.some((f) => f && f.kind === 'question');
      await touchChatRun(db, request.log, runId, pendingConfirm
        ? { step: turnIterations }
        : (hadQuestion
          ? { status: 'awaiting_user', step: turnIterations }
          : { status: 'done', finished: true }));

      // Трасса + structured-лог L3
      try {
        let rsFinal = null;
        try { rsFinal = await researchSvc.loadState(db, conversationId, { objectKey: researchObjectKey }); } catch (_) {}
        // ── L3: исследование закрываем сами, если модель не позвала finish ──
        // Живой прогон 18.12.2026: отчёт РП полный, а состояние осталось
        // `running` — следующие ходы считали разбор незавершённым.
        if (taskLevel === 'L3' && rsFinal && rsFinal.status !== 'done' && full
            && !pendingConfirm && !hadQuestion) {
          try {
            rsFinal = await researchSvc.finishResearch(db, conversationId, {
              verdict: 'отчёт выдан РП (research_finish моделью не вызван)',
              summary: String(full).replace(/\s+/g, ' ').slice(0, 2000),
              at: new Date().toISOString(),
            }, { objectKey: researchObjectKey });
          } catch (_) {}
        }
        // Если модель всё же вызвала research_finish — в findings уже её
        // вердикт; не перетираем его.
        void l3Finished;
        const durationMs = Math.max(0, Date.now() - turnStartedAt);
        const verdict = pendingConfirm ? 'partial'
          : (hadQuestion ? 'partial' : (full ? 'ok' : 'error'));
        await tracesSvc.finishTrace(db, traceId, {
          status: pendingConfirm ? 'awaiting_confirm'
            : (hadQuestion ? 'awaiting_user' : 'done'),
          durationMs,
          answerExcerpt: full,
          checklist: rsFinal && rsFinal.checklist,
          notes: rsFinal && rsFinal.notes,
          findings: rsFinal && rsFinal.findings,
          toolCalls: traceToolCalls,
          iterations: turnIterationsUsed || traceToolCalls.length,
        });
        if (taskLevel === 'L3') {
          request.log.info({
            event: 'mimir.run.l3',
            run_id: runId,
            trace_id: traceId,
            level: taskLevel,
            iterations: traceToolCalls.length,
            tools: traceToolCalls.map((t) => t.name).filter(Boolean).join(','),
            notes: rsFinal && Array.isArray(rsFinal.notes) ? rsFinal.notes.length : 0,
            duration_ms: durationMs,
            verdict,
          }, '[mimir-chat] L3 run summary');
        }
      } catch (_) { /* трасса не валит ход */ }

      // ── Резюме беседы (этап 23, 01.12.2026) ─────────────────────────────
      // ДЕФЕКТ по логам: `mimir_conversations.summary` был пуст у ВСЕХ 46
      // бесед, хотя канон 18.11 требует резюме в БД. Без него после рестарта
      // контекст терялся: модель начинала с нуля в длинном разговоре.
      //
      // Берём последнюю содержательную пару «вопрос → ответ» и обрезаем:
      // полное резюме делает отдельная модель, а здесь нужен якорь темы.
      if (conversationId && full && !pendingConfirm) {
        try {
          const brief = (text || '').replace(/\s+/g, ' ').slice(0, 200);
          const answerBrief = String(full).replace(/\s+/g, ' ').slice(0, 300);
          const stamp = new Date().toISOString().slice(0, 10);
          await db.query(
            `UPDATE mimir_conversations
                SET summary = $2, summary_upto_message_id = (
                      SELECT max(id) FROM mimir_messages WHERE conversation_id = $1),
                    updated_at = NOW()
              WHERE id = $1`,
            [conversationId, ('[' + stamp + '] В: ' + brief + ' | О: ' + answerBrief).slice(0, 1500)]
          );
        } catch (e) {
          request.log.warn({ err: e.message }, '[mimir-chat] summary write');
        }
      }

      // ── Сохранить переписку ───────────────────────────────────────────
      // Вопрос РП сохранён ДО стрима (см. ниже), здесь дописываем ответ.
      //
      // Особый случай — остановка на подтверждении: модель попросила
      // записать данные и текста не дала. Пустая строка ассистента в истории
      // выглядела бы как «Мимир промолчал», поэтому фиксируем сам факт
      // запроса: следующий вопрос увидит, на чём остановились.
      const qNode = Array.isArray(flowForHistory)
        ? flowForHistory.filter((f) => f && f.kind === 'question').slice(-1)[0]
        : null;
      const saveText = (full || (pendingConfirm
        ? 'Жду подтверждения: «' + confirmTitle(pendingConfirm.tool) + '».'
        : (qNode
          ? ('Жду ответа: «' + String(qNode.question || '').slice(0, 200) + '».')
          : '')))
        // Предупреждения сохраняем строками-маркерами: в ленте они рисуются
        // плашкой, а при перечитывании истории фронт снова вынимает их из
        // текста. Иначе находка жила бы до перезагрузки страницы.
        + (concerns.length
          ? '\n\n' + concerns.map((c) => '⚑ ВНИМАНИЕ: ' + c).join('\n')
          : '');
      // steps пишем ВСЕГДА при непустом flow — даже если saveText был пуст
      // (раньше ask_options с пустым full терял карточку вопроса после F5).
      flushSay(true);
      if (conversationId && (saveText || (flowForHistory && flowForHistory.length)
        || filesForHistory.length || blocksForHistory.length)) {
        // Куда писать ответ. Если строку сообщения создали на старте хода —
        // пишем именно в неё; иначе (миграция/старый контур) — в последнюю,
        // как раньше. Один helper на все записи, чтобы не плодить подзапросы.
        const asstId = Number(assistantMessageId) || 0;
        const patchAsst = async (sqlByLast, sqlById, params) => {
          if (asstId) {
            await db.query(sqlById, [asstId, ...params]);
          } else {
            await db.query(sqlByLast, [conversationId, ...params]);
          }
        };
        try {
          if (saveText) {
            await patchAsst(
              `UPDATE mimir_messages SET content = $2
                WHERE id = (SELECT id FROM mimir_messages
                             WHERE conversation_id = $1 AND role = 'assistant'
                             ORDER BY id DESC LIMIT 1)`,
              'UPDATE mimir_messages SET content = $2 WHERE id = $1',
              [saveText.slice(0, 40000)]
            );
            const chk = await db.query(
              `SELECT count(*)::int c FROM mimir_messages
                WHERE conversation_id = $1 AND role = 'assistant'`, [conversationId]
            );
            if (!chk.rows[0].c && !asstId) {
              await db.query(
                `INSERT INTO mimir_messages (conversation_id, role, content, created_at)
                 VALUES ($1,'assistant',$2,NOW())`,
                [conversationId, saveText.slice(0, 40000)]
              );
            }
            await db.query(
              `UPDATE mimir_conversations
                  SET message_count = (SELECT count(*) FROM mimir_messages WHERE conversation_id = $1),
                      last_message_at = NOW(),
                      last_message_preview = $2,
                      updated_at = NOW()
                WHERE id = $1`,
              [conversationId, text.slice(0, 200)]
            );
          }

          if (filesForHistory.length) {
            try {
              await patchAsst(
                `UPDATE mimir_messages SET metadata = COALESCE(metadata, '{}'::jsonb)
                        || jsonb_build_object('files', $2::jsonb)
                  WHERE id = (SELECT id FROM mimir_messages
                               WHERE conversation_id = $1 AND role = 'assistant'
                               ORDER BY id DESC LIMIT 1)`,
                `UPDATE mimir_messages SET metadata = COALESCE(metadata, '{}'::jsonb)
                        || jsonb_build_object('files', $2::jsonb)
                  WHERE id = $1`,
                [JSON.stringify(filesForHistory)]
              );
            } catch (e) {
              request.log.warn({ err: e.message }, '[mimir-chat] save message files');
            }
          }
          if (blocksForHistory.length) {
            try {
              await patchAsst(
                `UPDATE mimir_messages SET metadata = COALESCE(metadata, '{}'::jsonb)
                        || jsonb_build_object('blocks', $2::jsonb)
                  WHERE id = (SELECT id FROM mimir_messages
                               WHERE conversation_id = $1 AND role = 'assistant'
                               ORDER BY id DESC LIMIT 1)`,
                `UPDATE mimir_messages SET metadata = COALESCE(metadata, '{}'::jsonb)
                        || jsonb_build_object('blocks', $2::jsonb)
                  WHERE id = $1`,
                [JSON.stringify(blocksForHistory)]
              );
            } catch (e) {
              request.log.warn({ err: e.message }, '[mimir-chat] save message blocks');
            }
          }
          if (Array.isArray(flowForHistory) && flowForHistory.length) {
            try {
              await patchAsst(
                `UPDATE mimir_messages SET metadata = COALESCE(metadata, '{}'::jsonb)
                        || jsonb_build_object('steps', $2::jsonb, 'ms', $3::int, 'partial', false)
                  WHERE id = (SELECT id FROM mimir_messages
                               WHERE conversation_id = $1 AND role = 'assistant'
                               ORDER BY id DESC LIMIT 1)`,
                `UPDATE mimir_messages SET metadata = COALESCE(metadata, '{}'::jsonb)
                        || jsonb_build_object('steps', $2::jsonb, 'ms', $3::int, 'partial', false)
                  WHERE id = $1`,
                [
                  JSON.stringify(flowForHistory.slice(0, 200)),
                  Math.max(0, Math.round(Date.now() - turnStartedAt))
                ]
              );
            } catch (e) {
              request.log.warn({ err: e.message }, '[mimir-chat] save message steps');
            }
          }
        } catch (e) {
          request.log.warn({ err: e.message }, '[mimir-chat] save assistant message');
        }
      }
    } catch (e) {
      request.log.warn({ err: e.message }, '[mimir-chat] stream failed');
      // Сохранить то, что успело прийти: при обрыве РП не должен видеть
      // пустой пузырь (класс run #278). Даже без full пишем плейсхолдер.
      if (conversationId) {
        try {
          const broken = (full
            ? full.slice(0, 40000) + '\n\n[ответ прерван]'
            : ('Ответ прерван: '
              + String(e && e.message ? e.message : 'связь оборвалась').slice(0, 200)
              + '. Повторите вопрос — данные и файлы чата сохранены.'));
          if (assistantMessageId) {
            await db.query(
              `UPDATE mimir_messages SET content = $2 WHERE id = $1`,
              [assistantMessageId, broken]
            );
          } else {
            await db.query(
              `UPDATE mimir_messages SET content = $2
                WHERE id = (SELECT id FROM mimir_messages
                             WHERE conversation_id = $1 AND role = 'assistant'
                             ORDER BY id DESC LIMIT 1)`,
              [conversationId, broken]
            );
          }
          await db.query(
            `UPDATE mimir_conversations SET last_message_at = NOW(), updated_at = NOW()
              WHERE id = $1`, [conversationId]);
        } catch (_) { /* уже нечего спасать */ }
      }
      // Честно сообщаем причину, а не молчим: РП должен знать, что ответа нет.
      // Пустая казна роутера → викинг-фраза, без сырого 402 / stack.
      const friendly = (aiProvider.friendlyChatError
        ? aiProvider.friendlyChatError(e)
        : { code: 'provider_error', message: e.message || 'провайдер не ответил' });
      send({ type: 'error', error: friendly.message, code: friendly.code });
      // Прогон завершился ошибкой — в журнале это должно быть видно, иначе
      // sweeper примет его за зависший и пометит `interrupted` вместо `error`.
      await touchChatRun(db, request.log, runId, {
        status: 'error',
        errorText: String(friendly.message || e && e.message || 'провайдер не ответил').slice(0, 500),
        finished: true
      });
      try {
        const durationMs = Math.max(0, Date.now() - turnStartedAt);
        await tracesSvc.finishTrace(db, traceId, {
          status: 'error',
          durationMs,
          answerExcerpt: full,
          toolCalls: traceToolCalls,
          iterations: turnIterationsUsed || traceToolCalls.length,
          errorText: String(friendly.message || e && e.message || '').slice(0, 500),
        });
        if (taskLevel === 'L3') {
          request.log.info({
            event: 'mimir.run.l3',
            run_id: runId,
            trace_id: traceId,
            level: taskLevel,
            iterations: traceToolCalls.length,
            tools: traceToolCalls.map((t) => t.name).filter(Boolean).join(','),
            duration_ms: durationMs,
            verdict: 'error',
          }, '[mimir-chat] L3 run summary');
        }
      } catch (_) { /* трасса не валит ход */ }
    } finally {
      clearInterval(idleTimer);
      if (stepsSaveTimer) { clearTimeout(stepsSaveTimer); stepsSaveTimer = null; }
      // D-585 (21.12.2026): сначала снимаем лок и закрываем SSE — даже если
      // ниже что-то упадёт. Раньше исключение в блоке памяти (pendingConfirm
      // вне области видимости) обрывало finally ДО releaseConversationLock:
      // беседа навсегда оставалась «занятой», а поток не закрывался.
      try {
        // D-580 (WP7): фоновое извлечение устойчивых фактов о пользователе
        // (0–3 факта, дешёвая модель, не блокирует ответ; при memory:false
        // или memory_enabled=false — не пишем). Ошибка только warn.
        if (b.memory !== false && full && !pendingConfirm) {
          const memorySvc = require('../services/mimir-memory');
          const uText = String(text || '');
          const aText = String(full || '');
          setImmediate(() => {
            memorySvc.extractFactsAfterTurn(db, {
              userId: request.user.id,
              userText: uText,
              assistantText: aText,
              log: request.log,
              complete: (args) => aiProvider.complete(Object.assign({}, args, {
                model: process.env.MIMIR_MEMORY_EXTRACT_MODEL || undefined
              })),
            }).catch(() => {});
          });
        }
      } catch (e) {
        request.log.warn({ err: e && e.message }, '[mimir-chat] memory extract schedule');
      }
      // Лок беседы снимаем ВСЕГДА: иначе после любой ошибки чат навсегда
      // останется «занятым» и второй клиент будет получать 409.
      try { releaseConversationLock(); } catch (_) {}
      try { reply.raw.end(); } catch (_) {}
    }
  });

  /**
   * Подтверждение или отказ по write-инструменту.
   *
   * Зачем отдельный эндпоинт: `/message` дошёл до действия, которое меняет
   * данные (ТКП, письмо, смета), и остановился — модель не имеет права
   * нажимать «Создать» вместо РП. Кнопка в ленте шлёт сюда id подтверждения.
   *
   * Тело: { id, action: 'ok'|'cancel', conversation_id }
   *   • cancel — пишем в историю «РП отказался», данных не трогаем;
   *   • ok     — выполняем инструмент. Реальное исполнение write-tools ещё
   *     не включено (этап 2), executeTool вернёт requires_confirm —
   *     это ожидаемый ответ, а не ошибка.
   *
   * Запрос живёт в памяти процесса: после рестарта карточка станет
   * недействительной, и РП повторит действие из чата — это честнее, чем
   * выполнить запись по устаревшим аргументам.
   */
  fastify.post('/confirm', { preHandler: guard }, async (request, reply) => {
    const b = request.body || {};
    const id = String(b.id || '').trim();
    const action = String(b.action || '').trim();
    if (!id) return reply.code(400).send({ ok: false, error: 'нужен id подтверждения' });
    if (action !== 'ok' && action !== 'cancel') {
      return reply.code(400).send({ ok: false, error: "action должен быть 'ok' или 'cancel'" });
    }

    prunePendingConfirms();
    let req0 = PENDING_CONFIRMS.get(id);

    // ── Восстановление после рестарта (дефект 18.11.2026) ────────────────
    // Карта подтверждений живёт в памяти. Любой рестарт сервиса (деплой,
    // systemctl restart) её обнуляет, и РП, нажавший «Применить» через
    // минуту после выкатки, получал 410 «подтверждение устарело» — при том
    // что карточка на экране висела.
    //
    // Поэтому при промахе идём в журнал прогонов: там `pending_tool` и
    // `pending_args` пишутся перед остановкой цикла. Если строка есть и
    // прогон ждёт решения — восстанавливаем и продолжаем как обычно.
    // TTL остаётся: протухшее подтверждение по-прежнему не выполняется.
    if (!req0) {
      try {
        const rec = (await db.query(
          `SELECT conversation_id, user_id, pending_tool, pending_args, updated_at
             FROM mimir_chat_runs
            WHERE pending_confirm_id = $1
              AND status = 'awaiting_confirm'
            ORDER BY id DESC LIMIT 1`,
          [id]
        )).rows[0];
        if (rec && rec.pending_tool) {
          const age = Date.now() - new Date(rec.updated_at).getTime();
          if (Number.isFinite(age) && age <= CONFIRM_TTL_MS) {
            let pendingArgs = {};
            try {
              pendingArgs = typeof rec.pending_args === 'string'
                ? JSON.parse(rec.pending_args) : (rec.pending_args || {});
            } catch (_) { pendingArgs = {}; }
            req0 = {
              tool: rec.pending_tool,
              args: pendingArgs,
              conversationId: rec.conversation_id,
              userId: rec.user_id,
              at: new Date(rec.updated_at).getTime()
            };
            PENDING_CONFIRMS.set(id, req0);
            request.log.info({ tool: rec.pending_tool, age },
              '[mimir-chat] подтверждение восстановлено из журнала прогонов');
          }
        }
      } catch (e) {
        // Таблицы нет или иная схема — это не повод падать: ниже отдадим 410.
        if (String(e.code || '') !== '42P01') {
          request.log.warn({ err: e.message }, '[mimir-chat] восстановление подтверждения');
        }
      }
    }

    if (!req0) {
      return reply.code(410).send({
        ok: false,
        error: 'подтверждение устарело или уже выполнено — повторите действие в чате',
        code: 'CONFIRM_EXPIRED'
      });
    }

    // Чужое подтверждение не выполняем: id угадываем, а действие необратимое.
    const userId = Number(request.user.id) || 0;
    if (req0.userId && userId && req0.userId !== userId) {
      return reply.code(403).send({ ok: false, error: 'это подтверждение другого пользователя' });
    }

    // id одноразовый: снимаем сразу, чтобы двойной клик не сделал два ТКП.
    PENDING_CONFIRMS.delete(id);

    const conversationId = Number(b.conversation_id) || Number(req0.conversationId) || 0;
    const tool = req0.tool;
    const args = req0.args || {};

    /** Дописать строку в историю чата. Молча падать нельзя — лог и дальше. */
    /**
     * Записать реплику в историю.
     *
     * `meta` — служебные поля для наблюдаемости (этап 23, 01.12.2026):
     * раньше «какой инструмент сработал и чем кончился» восстанавливалось
     * только разбором текста ответа. Теперь пишется структурно:
     *   { tool, outcome: 'ok'|'error'|'partial'|'not_implemented' }
     */
    async function saveLine(role, content, meta) {
      if (!conversationId) return;
      try {
        await db.query(
          `INSERT INTO mimir_messages (conversation_id, role, content, metadata, created_at)
           VALUES ($1,$2,$3,$4::jsonb,NOW())`,
          [conversationId, role, String(content).slice(0, 20000),
            meta ? JSON.stringify(meta) : null]
        );
        await db.query(
          `UPDATE mimir_conversations
              SET message_count = (SELECT count(*) FROM mimir_messages WHERE conversation_id = $1),
                  last_message_at = NOW(),
                  last_message_preview = $2,
                  updated_at = NOW()
            WHERE id = $1`,
          [conversationId, String(content).slice(0, 200)]
        );
      } catch (e) {
        request.log.warn({ err: e.message }, '[mimir-chat] confirm save line');
      }
    }

    if (action === 'cancel') {
      // Отказ — тоже факт диалога: без него в истории будет «модель
      // попросила подтверждение» и тишина, и следующий вопрос перечитает ту же развилку.
      await saveLine('assistant', 'РП отказался от действия «' + confirmTitle(tool) + '».');
      // Прогон закрываем как `cancelled`: ожидание снято, sweeper его не тронет.
      try {
        await db.query(
          `UPDATE mimir_chat_runs
              SET status = 'cancelled', finished_at = NOW(), pid = NULL,
                  pending_tool = NULL, pending_args = NULL, pending_confirm_id = NULL,
                  updated_at = NOW()
            WHERE pending_confirm_id = $1 AND status = 'awaiting_confirm'`,
          [id]
        );
      } catch (e) {
        if (String(e.code || '') !== '42P01') {
          request.log.warn({ err: e.message }, '[mimir-chat] confirm cancel run');
        }
      }
      // D-580 (WP1-1.3): трасса, ждавшая подтверждения, тоже закрывается.
      try {
        const ctr = (await db.query(
          `SELECT t.id FROM mimir_chat_traces t
             JOIN mimir_chat_runs r ON r.id = t.run_id
            WHERE r.pending_confirm_id = $1
            ORDER BY t.id DESC LIMIT 1`, [id]
        )).rows[0];
        if (ctr) {
          await db.query(
            `UPDATE mimir_chat_traces
                SET status = 'cancelled', finished_at = COALESCE(finished_at, NOW()), updated_at = NOW()
              WHERE id = $1 AND status IN ('awaiting_confirm','running')`,
            [Number(ctr.id)]
          );
        }
      } catch (_) { /* трасса не валит confirm */ }
      return { ok: true, cancelled: true, tool };
    }

    let result;
    try {
      // D-580: в /confirm контекст восстанавливаем из ЖУРНАЛА ПРОГОНА
      // (pending_args: tender_id/pre_tender_id/work_id/session_uid — их пишет
      // цикл чата), потому что у mimir_conversations нет колонок объекта.
      // Без этого write после подтверждения терял session_uid и падал.
      let confirmCtx = null;
      try {
        const runRow = (await db.query(
          `SELECT conversation_id, pending_args,
                  (SELECT session_uid FROM tkp_quick_sessions
                    WHERE (pending_args->>'session_uid') IS NOT NULL
                      AND session_uid = pending_args->>'session_uid' LIMIT 1) AS sess_uid
             FROM mimir_chat_runs
            WHERE pending_confirm_id = $1
            ORDER BY id DESC LIMIT 1`, [id]
        )).rows[0];
        let pArgs = (runRow && runRow.pending_args) || {};
        if (typeof pArgs === 'string') { try { pArgs = JSON.parse(pArgs); } catch (_) { pArgs = {}; } }
        confirmCtx = {
          session_uid: (runRow && runRow.sess_uid) || pArgs.session_uid || null,
          tender_id: pArgs.tender_id || null,
          pre_tender_id: pArgs.pre_tender_id || null,
          work_id: pArgs.work_id || null
        };
        if (!confirmCtx.session_uid && (confirmCtx.tender_id || confirmCtx.pre_tender_id || confirmCtx.work_id)) {
          const found = await sessionForConfirmCtx(db, confirmCtx);
          if (found) confirmCtx.session_uid = found;
        }
      } catch (_) { /* таблицы может не быть — не валим confirm */ }
      result = await agentTools.executeTool(db, request.user, tool, args,
        { fastify, token: authTokenFromReq(request), contextRef: confirmCtx });
    } catch (e) {
      result = 'не удалось: ' + (e && e.message ? e.message : 'неизвестная ошибка');
    }
    const resultStr = String(result == null ? '' : result);

    /**
     * Закрыть прогон, ждавший этого подтверждения (F-5).
     *
     * Без этого запись навсегда осталась бы `awaiting_confirm`: sweeper через
     * час пометил бы её `interrupted`, хотя РП ответил. Статус — фактический
     * (`done` / `error`), чтобы по журналу было видно, чем кончилось.
     */
    // D-580 (WP1-1.3): id прогона и его трассы находим ДО закрытия — пока
    // pending_confirm_id ещё связывает их. Иначе после UPDATE трассу не
    // найти (раньше `/confirm` закрывал прогон, а трасса навсегда оставалась
    // `awaiting_confirm` — trace 1 на проде).
    let confirmRunId = 0;
    let confirmTraceId = 0;
    try {
      const rr = (await db.query(
        `SELECT id FROM mimir_chat_runs WHERE pending_confirm_id = $1 ORDER BY id DESC LIMIT 1`, [id]
      )).rows[0];
      if (rr) confirmRunId = Number(rr.id) || 0;
      if (confirmRunId) {
        const tr = (await db.query(
          `SELECT id FROM mimir_chat_traces WHERE run_id = $1 ORDER BY id DESC LIMIT 1`, [confirmRunId]
        )).rows[0];
        if (tr) confirmTraceId = Number(tr.id) || 0;
      }
    } catch (_) { /* таблиц может не быть */ }

    async function closeRun(status, errorText) {
      try {
        await db.query(
          `UPDATE mimir_chat_runs
              SET status = $2, finished_at = NOW(), pid = NULL,
                  pending_tool = NULL, pending_args = NULL, pending_confirm_id = NULL,
                  error_text = COALESCE($3::text, error_text),
                  last_tool = COALESCE(last_tool, $4::text),
                  updated_at = NOW()
            WHERE pending_confirm_id = $1 AND status = 'awaiting_confirm'`,
          [id, status, errorText ? String(errorText).slice(0, 500) : null, tool || null]
        );
      } catch (e) {
        if (String(e.code || '') !== '42P01') {
          request.log.warn({ err: e.message }, '[mimir-chat] confirm run close');
        }
      }
      // D-580 (WP1-1.3): закрываем именно ту трассу, что ждала этого confirm.
      try {
        if (confirmTraceId) {
          const tracesSvc = require('../services/mimir-chat-traces');
          const trStatus = (status === 'done' || status === 'partial') ? 'done'
            : status === 'cancelled' ? 'cancelled' : 'error';
          await tracesSvc.touchTrace(db, confirmTraceId, {
            status: trStatus,
            errorText: errorText ? String(errorText).slice(0, 2000) : null,
            finished: true,
          });
        }
      } catch (_) { /* трасса не валит confirm */ }
    }

    // ── Что именно сказать в историю (F-3, 18.11.2026) ──────────────────
    // Раньше здесь безусловно писалось «Подтверждено действие …». Это была
    // прямая ложь в двух случаях: инструмент снова отвечал `requires_confirm`
    // (конвейера нет) и инструмент честно отказывал (`ok:false`). РП видел
    // «Подтверждено», шёл в карточку — и не находил там ничего.
    //
    // Теперь историю пишем по ФАКТИЧЕСКОМУ результату: разбираем JSON-ответ
    // инструмента и выбираем формулировку. Если JSON не разобрался —
    // считаем результат состоявшимся (инструмент вернул текст, например id
    // письма), но и здесь «Подтверждено» не пишем без признака успеха.
    const outcome = classifyToolOutcome(resultStr);
    if (outcome.kind === 'not_implemented' || outcome.kind === 'requires_confirm') {
      // Такая карточка могла появиться ДО выкатки (или прийти из старого
      // клиента). Факт в историю пишем обязательно: иначе РП нажал кнопку,
      // увидел пустоту и не понял, что действие даже не начиналось.
      const why = outcome.detail || 'инструмент не выполняется в этой версии';
      await saveLine('assistant',
        'Действие «' + confirmTitle(tool) + '» НЕ выполнено — ' + why,
        { tool, outcome: outcome.kind });
      // Отказ инструмента — повод для warn: раньше такие строки шли уровнем
      // info, и в журнале сбоев было «0», хотя отказы были.
      request.log.warn({ tool, outcome: outcome.kind, reason: why.slice(0, 150) },
        '[mimir] tool refused');
      await closeRun('not_implemented', why);
      return {
        ok: false,
        tool,
        status: outcome.kind,
        result: resultStr,
        error: why
      };
    }

    if (outcome.kind === 'error' || outcome.kind === 'partial') {
      // «НЕ выполнено» — только для полного отказа. Частичный успех (письмо
      // создано, номер не выдан) писался бы как провал, хотя запись в базе
      // есть: РП пошёл бы создавать письмо второй раз.
      const head = outcome.kind === 'partial'
        ? 'Действие «' + confirmTitle(tool) + '» выполнено ЧАСТИЧНО.\n'
        : 'Действие «' + confirmTitle(tool) + '» НЕ выполнено.\n';
      await saveLine('assistant', head + outcome.detail,
        { tool, outcome: outcome.kind, reason: String(outcome.detail || '').slice(0, 300) });
      await closeRun(outcome.kind === 'partial' ? 'partial' : 'error', outcome.detail);
      return {
        ok: outcome.kind === 'partial',
        tool,
        status: outcome.kind,
        result: resultStr,
        error: outcome.kind === 'partial' ? null : outcome.detail,
        message: outcome.kind === 'partial' ? outcome.detail : null
      };
    }

    // Успешный путь: в ЧАТ — человеческий текст, служебный JSON — только
    // модели, если он нужен для следующего шага.
    //
    // ── Дефект 04.12.2026 (видно в переписке Дениса, msg 3073) ───────────
    // Здесь дописывался ВЕСЬ `resultStr`, а это JSON инструмента:
    //   {"ok":true,"path":"Платежное_поручение…docx","size":2560,
    //    "url":"/api/mimir-chat/agent-file?name=%D0%9F…","download_url":…,
    //    "mime":"application/vnd…"}
    // РП видел в чате процентно-закодированную ссылку и сырой объект. На
    // проде 40 таких сообщений. Служебные поля (`ok`/`size`/`url`/`mime`)
    // человеку не нужны: файл уже приходит карточкой из `metadata.files`,
    // суммы и id — из `message`.
    //
    // Оставляем только то, что несёт смысл для человека: если `message` нет,
    // а JSON есть — собираем читаемую сводку вместо дампа.
    const humanText = outcome.message || summarizeToolJson(resultStr) || resultStr;
    await saveLine('assistant',
      'Выполнено действие «' + confirmTitle(tool) + '».\n' + humanText.slice(0, 20000),
      { tool, outcome: 'ok', raw_result: resultStr.slice(0, 4000) });

    // ── Файл в историю после подтверждения (02.12.2026) ─────────────────
    // ДЕФЕКТ: `metadata.files` писал только `/message`. Если файл создавался
    // через карточку подтверждения (а `make_report_any`, `make_excel`,
    // `make_tkp` ходят именно так), карточка жила только в памяти вкладки.
    // РП обновлял страницу — файл исчезал из ленты, хотя лежал на диске.
    //
    // Теперь после успешного исполнения собираем артефакты тем же парсером,
    // что и живой стрим, и дописываем в metadata последнего ответа.
    try {
      const arts = mimirArtifacts.extractArtifacts(tool, resultStr);
      if (arts.length) {
        // Пишем к строке, которую только что создал saveLine: она последняя.
        await db.query(
          `UPDATE mimir_messages SET metadata = COALESCE(metadata, '{}'::jsonb)
                  || jsonb_build_object('files', $2::jsonb)
            WHERE id = (SELECT id FROM mimir_messages
                         WHERE conversation_id = $1 AND role = 'assistant'
                         ORDER BY id DESC LIMIT 1)`,
          [conversationId, JSON.stringify(arts)]
        );
      }
      const blks = mimirArtifacts.extractBlocks(tool, resultStr);
      if (blks.length) {
        await db.query(
          `UPDATE mimir_messages SET metadata = COALESCE(metadata, '{}'::jsonb)
                  || jsonb_build_object('blocks', $2::jsonb)
            WHERE id = (SELECT id FROM mimir_messages
                         WHERE conversation_id = $1 AND role = 'assistant'
                         ORDER BY id DESC LIMIT 1)`,
          [conversationId, JSON.stringify(blks)]
        );
      }
    } catch (e) {
      request.log.warn({ err: e.message }, '[mimir-chat] confirm: save files');
    }

    // ── Продолжение цикла (этап 0м) ──────────────────────────────────────
    // Раньше здесь был `return`, и после «Применить» наступала тишина: модель
    // заново не вызывалась, следующий шаг не показывался. Теперь догоняющий
    // виток: результат уходит модели как `role:'tool'`, она говорит, что
    // сделано и что дальше. Если хочет ещё действие — придёт новая карточка.
    //
    // Ошибка продолжения НЕ отменяет факт выполнения: `closeRun('done')`
    // стоит выше, история записана, РП видит результат.
    let cont = { finalText: '', pendingConfirm: null, steps: 0 };
    try {
      cont = await runAfterConfirm({
        db,
        user: request.user,
        conversationId,
        ref: req0.ref || {},
        tool,
        callId: req0.callId || null,
        resultStr,
        send: (ev) => { /* /confirm не отдаёт SSE — события уходят в ответ */ },
        log: request.log
      });
    } catch (e) {
      request.log.warn({ err: e.message }, '[mimir-chat] confirm: continue failed');
    }
    await closeRun('done');

    return {
      ok: true,
      tool,
      status: outcome.kind,
      result: resultStr,
      // ── Файл клиенту (02.12.2026) ────────────────────────────────────────
      // ДЕФЕКТ со скриншота заказчика: ответ `/confirm` содержал `result`
      // строкой JSON, а клиент рисует карточку файла ТОЛЬКО из готового
      // массива `artifacts`. Мы писали файлы в базу (metadata.files), но в
      // ответе их не отдавали — и РП читал «Файл в чате», не видя файла.
      //
      // Возвращаем артефакты явно: клиент рисует карточку сразу, а история
      // (metadata.files) остаётся для F5.
      artifacts: (() => {
        try { return mimirArtifacts.extractArtifacts(tool, resultStr); }
        catch (_) { return []; }
      })(),
      // Пакет D: визуальные блоки (таблица what-if и т.п.) клиенту сразу.
      blocks: (() => {
        try { return mimirArtifacts.extractBlocks(tool, resultStr); }
        catch (_) { return []; }
      })(),
      // `message` — то, что фронт покажет РП вместо безликого «готово».
      message: outcome.message || null,
      // ── Продолжение: что сказать после действия ─────────────────────────
      // `followup` — текст модели «сделано, предлагаю дальше» (фронт печатает
      // его в ленту сразу, не дожидаясь вопроса РП).
      followup: cont.finalText || null,
      // `next_confirm` — если модель просит следующее действие, фронт рисует
      // готовую карточку без второго круга.
      next_confirm: cont.pendingConfirm || null
    };
  });

  /**
   * Приложить документ в чат.
   * Файл уже лежит в базе (вложения письма или documents тендера) — РП
   * выбирает его из перечня. Так не бывает «файла, который Мимир не прочитает»:
   * если текст не извлечён, отвечаем прямо.
   */
  fastify.post('/attach', { preHandler: guard }, async (request, reply) => {
    const b = request.body || {};
    const ref = refFrom(b);
    const name = String(b.name || '').trim();
    if (!name) return reply.code(400).send({ ok: false, error: 'не указано имя документа' });
    // Полный текст документа по имени — тоже чтение чужого объекта (F-6):
    // без проверки любой PM мог бы вытащить ТЗ чужого тендера.
    const acc = await assertTenderAccess(request.user, ref);
    if (!acc.ok) return reply.code(acc.code || 403).send({ ok: false, error: acc.error });
    try {
      // `loadDocumentText` сам разворачивает цепочку (А4), поэтому по
      // `work_id` документ тендера/заявки тоже найдётся — отдельная ветка не
      // нужна, но проверка прав выше обязательна: без неё `work_id` был бы
      // обходом (объект не проверен, а документы читаются).
      const r = await mimirChat.loadDocumentText(db, ref, name);
      if (!r.ok) return reply.code(422).send({ ok: false, error: r.error, code: 'DOC_NOT_READABLE' });
      return {
        ok: true,
        document: { name: r.name, text: r.text, truncated: r.truncated, chars: r.text.length }
      };
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  // ── D-580 (WP8): субагенты Мимира — API для модалки (как в Cursor) ─────
  // GET /api/mimir-chat/subagent/:id — полный prompt_sent + answer_text +
  // tool_calls для клика по карточке агента; GET /api/mimir-chat/subagents
  // ?conversation_id= — список агентов беседы. Права: владелец (или ADMIN);
  // чужое личное — 404.
  // События субагентов в ленту: SSE чата уже открыт, поэтому отдаём их через
  // отдельный лёгкий эндпоинт-опрос? Нет: основной SSE /message подписан на
  // события беседы ниже (через subscribeSubagents).
  fastify.get('/subagent/:id', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    try {
      const sub = require('../services/mimir-subagents');
      const row = await sub.getOne(db, request.user, request.params.id);
      if (!row) return reply.code(404).send({ ok: false, error: 'субагент не найден' });
      return { ok: true, subagent: row };
    } catch (e) { return reply.code(500).send({ ok: false, error: e.message }); }
  });

  fastify.get('/subagents', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    try {
      const sub = require('../services/mimir-subagents');
      const convId = Number(request.query.conversation_id) || 0;
      if (!convId) return reply.code(400).send({ ok: false, error: 'нужен conversation_id' });
      const rows = await sub.list(db, request.user, convId, request.query.limit);
      return { ok: true, subagents: rows };
    } catch (e) { return reply.code(500).send({ ok: false, error: e.message }); }
  });

  fastify.post('/subagent/:id/send', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    try {
      const sub = require('../services/mimir-subagents');
      const r = await sub.send(db, request.user, request.params.id, (request.body || {}).message);
      if (!r.ok) return reply.code(400).send(r);
      return r;
    } catch (e) { return reply.code(500).send({ ok: false, error: e.message }); }
  });
};

// ── D-580 (WP8/WP10): подписка SSE чата на события субагентов/ресёрча ─────
// Подписка на глобальную шину: /message внутри `send` пробрасывает события
// агентов/заданий в своё SSE-соединение (см. hook в /message).
module.exports.subagentSubscribe = (conversationId, fn) => require('../services/mimir-subagents').subscribe(conversationId, fn);
module.exports.researchJobSubscribe = (jobId, fn) => require('../services/mimir-research-job').subscribe(jobId, fn);

// ── Sweeper прогонов доступен снаружи (src/index.js вызывает его на старте).
// Плагин-функция регистрируется Fastify, поэтому вешать свойства на неё —
// обычный приём: так же отдаёт свои хелперы pm-duty (`module.exports.*`).
module.exports.resumeStaleRuns = resumeStaleRuns;
module.exports.sweepStaleRuns = sweepStaleRuns;
// D-580 (WP1-1.3): graceful drain для src/index.js и /api/health.
module.exports.activeChatRunCount = activeChatRunCount;
module.exports.isDraining = isDraining;
module.exports.setDraining = setDraining;
module.exports.waitForChatRunsIdle = waitForChatRunsIdle;
module.exports.interruptActiveOnShutdown = interruptActiveOnShutdown;
// Разборщики ответов вынесены наружу для проверки без живого провайдера:
// vision ломается молча (модель просто «не видит» картинок), поэтому
// границы — лимит страниц, отсев не-страниц — должны быть проверяемы.
module.exports.extractPagesForVision = extractPagesForVision;
module.exports.classifyToolOutcome = classifyToolOutcome;
// D-580 (WP2-2.3): проверка арифметики ответа — для юнит-тестов.
module.exports.verifyAnswerArithmetic = verifyAnswerArithmetic;
// D-585 (21.12.2026): разбор сегодняшних багов — сравнение темы L3-плана.
module.exports.isSameResearchTopic = isSameResearchTopic;

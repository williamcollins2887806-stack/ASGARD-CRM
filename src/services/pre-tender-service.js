/**
 * ASGARD CRM — Pre-Tender Service
 * Общая логика создания/анализа предварительных заявок
 * Используется из routes/pre_tenders.js и services/imap.js
 */

'use strict';

const db = require('./db');
const aiProvider = require('./ai-provider');
const fs = require('fs');
const path = require('path');

// ── System prompt для AI-анализа заявок ──────────────────────────────

const SYSTEM_PROMPT = `Ты — старший аналитик тендерного отдела ООО "Асгард Сервис".

ПРОФИЛЬ КОМПАНИИ:
- Обслуживание трубопроводов (химическая чистка, диагностика, ремонт, гидроиспытания)
- HVAC системы (вентиляция, кондиционирование, отопление, дымоудаление)
- Работы на нефтегазовых объектах (НПЗ, ГПЗ, МЛСП, КС)
- Монтажные и пусконаладочные работы (технологические трубопроводы, металлоконструкции)
- Сервисное обслуживание промышленного оборудования
- Антикоррозионная защита, теплоизоляция
- Работы на высоте, в ограниченных пространствах

ОПЫТ: Арктическая платформа "Приразломная", Хабаровский НПЗ, Омский НПЗ,
объекты Роскосмос, "Газпром нефть", "Лукойл", промышленные предприятия по всей России.

ЗАДАЧА: Проанализировать входящую заявку и дать структурированную рекомендацию.

ФОРМАТ ОТВЕТА (строго JSON, без markdown):
{
  "work_title": "Короткое название работы, 3-8 слов, без кавычек и переносов. Например: «Химическая промывка теплообменника»",
  "work_type": "Тип работ из списка ниже или null",
  "summary": "Развёрнутый отчёт по заявке (3-5 предложений)",
  "color": "green|yellow|red",
  "recommendation": "Конкретная рекомендация 2-3 предложения",
  "work_match_score": 0-100,
  "workload_warning": "Предупреждение о загрузке или null",
  "confidence": 0.0-1.0,
  "urgency": "high|medium|low",
  "auto_suggestion": "accept_green|review|reject_red|need_info",
  "risk_factors": ["фактор 1", "фактор 2"],
  "required_specialists": ["сварщик НАКС", "монтажник", "инженер ПНР"],
  "scope_items": [
    { "name": "Промывка теплообменника", "volume": 12, "unit": "м³" }
  ],
  "extracted_data": {
    "customer_name": "полное название организации",
    "customer_short_name": "сокращение или null",
    "customer_inn": "... или null",
    "contact_person": "... или null",
    "contact_phone": "... или null",
    "contact_phone2": "... или null",
    "work_description": "Что именно нужно сделать — 2-4 предложения деловым языком, НЕ копия письма",
    "work_location": "... или null",
    "work_deadline": "YYYY-MM-DD или null (крайний срок подачи КП)",
    "work_start_plan": "YYYY-MM-DD или null (начало работ)",
    "work_end_plan": "YYYY-MM-DD или null (окончание работ)",
    "estimated_sum": число или null,
    "contacts": [
      {
        "name": "ФИО контактного лица или null",
        "position": "должность или null",
        "phone": "+7XXXXXXXXXX или null",
        "phone2": "второй номер или null",
        "ext": "добавочный (только цифры) или null",
        "email": "почта или null",
        "role": "contact | fax | hotline | unknown",
        "confidence": "high | medium | low"
      }
    ]
  }
}

ПРАВИЛА contacts (контакты из документов и подписей):
- Собирай контакты ТОЛЬКО заказчика. Не бери техподдержку ЭТП/площадки,
  баннеры, рекламные блоки, номера из шапки бланка без привязки к человеку.
- Если номер указан вместе с ФИО/должностью — это один контакт (name+position+phone).
- Добавочный выделяй отдельно: «+7 (495) 280-00-66 доб. 2770» →
  phone: "+74952800066", ext: "2770".
- 8-800 берём ТОЛЬКО если рядом есть ФИО или добавочный — иначе это общая
  линия, пропускай.
- role="fax" — факс, role="hotline" — общая линия, role="unknown" — номер есть,
  но непонятно чей. Такие НЕ делаем основным контактом.
- Не дублируй один и тот же номер. Нет контактов — пустой массив [].

ПРАВИЛА work_title:
- Это ЗАГОЛОВОК карточки в канбане. 3-8 слов. Без «Здравствуйте», без подписей,
  без цитат переписки, без адресов почты, без «Отправлено из мобильной Яндекс Почты».
- Формула: [тип работ] [объект/оборудование]. Пример: «Травление сосуда 6301С18».
- Пиши с заглавной буквы, без точки в конце.

ПРАВИЛА extracted_data.work_description:
- Перескажи задачу своими словами деловым языком: что за оборудование, что с ним
  сделать, какие условия (срок, место, особые требования).
- НЕ копируй тело письма и служебные строки пересылки. Если данных мало —
  напиши то, что понятно, не выдумывай.

ПРАВИЛА scope_items (объёмы работ):
- Ищи объём ВЕЗДЕ: в тексте письма, в ТЗ, в спецификации, в ведомости объёмов,
  в чертежах (в т.ч. внутри ZIP-архива с КД), в карточке клиента, в паспорте оборудования.
- Если в заявке названа МОДЕЛЬ оборудования (например «котёл Viessmann Vitomax 100HS
  тип М33А 1,3 т/ч», «АВО АВГ-75», «КУ-101») и объёма нет — ПОСЧИТАЙ его по
  характеристикам этой модели из блока «СПРАВКА ПО ОБОРУДОВАНИЮ»:
  площадь поверхности нагрева (м²), объём воды (м³), количество секций.
  В поле name допиши «(по паспорту модели)», чтобы РП видел, что это оценка.
- ВАЖНО: создавай ОТДЕЛЬНУЮ позицию на КАЖДЫЙ измеримый объём. Для промывки котла
  это минимум ДВЕ строки: «Химическая промывка поверхностей нагрева — N м²
  (по паспорту)» и «Промывка/заполнение водяного объёма — N м³ (по паспорту)».
  Не сворачивай всё в одну строку «компл.» — тогда РП не видит объём и не может
  оценить трудозатраты.
- «компл.» допустим только как ДОПОЛНИТЕЛЬНАЯ строка (например «Промывочная
  установка — 1 компл.»), но не вместо измеримых м²/м³.
- Перечисли КАЖДУЮ работу отдельной позицией со СВОЕЙ единицей измерения.
  Чистка ёмкости — м³. Мойка/травление поверхности — м². Сварка — стыков.
  Трубы — п.м. Оборудование — шт/компл. Люди — чел·смен. Котёл целиком — компл.
- volume — ЧИСЛО (например 400), unit — единица («м²»).
- volume: null ТОЛЬКО если объёма нет нигде и модель не опознана. Не ставь 0.
- Если объём не назван и модель не опознана — верни пустой массив [].

ПРАВИЛА СРОКОВ (extracted_data.work_deadline / work_start_plan / work_end_plan):
- work_deadline — крайний срок подачи КП/оценки (формат YYYY-MM-DD).
  Фразы «в срок до 20.10.2026», «предоставить до …» → это work_deadline.
- work_start_plan / work_end_plan — сроки ВЫПОЛНЕНИЯ работ, если названы.
- Даты бери из текста письма и вложений. Ничего не выдумывай: нет даты — null.

ПРАВИЛА КОНТАКТОВ:
- contact_phone — основной телефон заказчика. Если в письме/карточке их
  несколько — бери городской рабочий, а мобильный укажи в contact_phone2.
- contact_person — ФИО контактного лица (не форвардера-сотрудника).
- customer_name — НАЗВАНИЕ ОРГАНИЗАЦИИ из карточки клиента/подписи/ИНН-блока.
  НЕ ФИО отправителя. Если есть полная форма («Общество с ограниченной
  ответственностью «ДМИТРОВСКИЙ БЕЛКОВЫЙ КОМБИНАТ»») — используй её, а
  сокращение («ООО «ДБК»») укажи в customer_short_name.

ПРАВИЛА ТИПОВ РАБОТ (поле ai_work_type определяется из scope_items):
используй термины профиля: «Химическая промывка», «Гидромеханическая очистка»,
«Очистка теплообменников», «Очистка резервуаров», «Очистка трубопроводов»,
«Травление», «Пассивация», «Очистка АВО», «Очистка котлов», «Промывка систем отопления»,
«Вентиляция и кондиционирование», «Монтажные работы», «Сварочные работы (НАКС)»,
«Антикоррозионная обработка», «Теплоизоляция», «ПНР», «Диагностика», «Другое».

ПРАВИЛА МАРКИРОВКИ:
🟢 GREEN (work_match_score >= 70): Точно наш профиль, есть опыт и специалисты
🟡 YELLOW (work_match_score 30-69): Частично наш профиль, есть риски или нужна доп.информация
🔴 RED (work_match_score < 30): Не наш профиль, невыполнимо, или нерентабельно

ПРАВИЛА СРОЧНОСТИ (urgency):
- high: дедлайн менее 14 дней ИЛИ указано "срочно/urgent"
- medium: дедлайн 14-45 дней
- low: дедлайн более 45 дней или не указан

ПРАВИЛА AUTO_SUGGESTION:
- accept_green: confidence >= 0.85 и color = green → можно сразу принимать
- reject_red: confidence >= 0.85 и color = red → можно сразу отклонять
- need_info: не хватает данных для оценки (нет ТЗ, суммы, сроков)
- review: все остальные случаи → нужен ручной разбор

В summary укажи:
1. Что за работа и для кого
2. Наш ли это профиль (конкретные пересечения)
3. Есть ли подобный опыт на аналогичных объектах
4. Риски и сложности
5. Какие специалисты потребуются`;

// ── Создание заявки из письма ────────────────────────────────────────

/**
 * Достать телефон и название компании из подписи письма. (23.11.2026)
 *
 * ЗАЧЕМ. ИИ отдаёт ФИО подписанта как customer_name и часто пропускает
 * телефон из подписи. Из-за этого не срабатывает дедупликация с заявкой
 * из звонка, где есть только телефон: инцидент #5733 → дубль #1027.
 *
 * Ищем по строкам подписи:
 *   - телефон: «тел», «сот», «моб», «phone», «+7 ...»;
 *   - компанию: строки с ОПФ (ООО/АО/МЭУ/ТД), либо «<...>» как в
 *     «МЭУ ТД <Нижегородские Автокомпоненты>».
 *
 * @param {string} text — body_text или body_html письма
 * @returns {{phone: string|null, company: string|null}}
 */
function extractSignatureData(text) {
  const out = { phone: null, company: null, contactName: null };
  const raw = String(text || '');
  if (!raw) return out;

  // HTML → текст: убираем теги, но сохраняем <...> внутри текста компании.
  // Поэтому сначала вырезаем только известные теги, а не всё в угловых скобках.
  const plain = raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[a-z/!][^>]*>/gi, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#160;/g, ' ');

  const lines = plain.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);

  // ── ТЕЛЕФОН ────────────────────────────────────────────────────────
  // Приоритет: строки с подписью «тел/сот/моб». ВАЖНО (23.11.2026): берём
  // ПЕРВУЮ, где реально есть полный номер. Ошибка первой версии: `find`
  // возвращал «раб. тел. 3-46-72» (городской без кода) и на этом
  // останавливался, хотя ниже стоял «сот. тел. +7 910 106-84-61».
  const tail = lines.slice(-40);
  const labelledLines = tail.filter((l) => /(тел|сот|моб|phone|т\.)\s*[:.]?\s*\+?\d/i.test(l));

  const pickPhone = (s) => {
    // Мобильный: 11 цифр, начинается с 7 или 8, код оператора 9xx.
    // ВАЖНО (23.11.2026): первая версия ловила даты и суммы — в письме
    // Стройтрансгаза нашёлся «71111261655» из строки
    // «Sent: Monday, November 23, 2026 12:21 PM». Поэтому требуем, чтобы
    // после 7/8 шёл код 9xx (мобильные) или 3/4/8 (городские с кодом).
    const txt = String(s);

    // Пропускаем строки с датами и временем: там цифры похожи на телефон.
    if (/\b(19|20)\d{2}\b/.test(txt) && /\d{1,2}:\d{2}/.test(txt)) return null;
    if (/(sent|date|дата|время|created|received)/i.test(txt)) return null;

    // Российский мобильный: +7/8 + 9xx + 7 цифр. Разделители любые.
    const mob = txt.match(/(?:\+7|8)[\s(-]*9(\d{2})[\s)-]*(\d{3})[\s-]*(\d{2})[\s-]*(\d{2})/);
    if (mob) return '79' + mob[1] + mob[2] + mob[3] + mob[4];

    // Городской с кодом: +7 (495) 123-45-67 и подобные.
    const city = txt.match(/(?:\+7|8)[\s(-]*([348]\d{2})[\s)-]*(\d{3})[\s-]*(\d{2})[\s-]*(\d{2})/);
    if (city) return '7' + city[1] + city[2] + city[3] + city[4];

    return null;
  };

  for (const l of labelledLines) {
    const p = pickPhone(l);
    if (p) { out.phone = p; break; }
  }
  // Запасной путь: любой номер в конце письма.
  if (!out.phone) {
    for (let i = tail.length - 1; i >= 0; i--) {
      const p = pickPhone(tail[i]);
      if (p) { out.phone = p; break; }
    }
  }

  // ── КОМПАНИЯ ───────────────────────────────────────────────────────
  // 1. Явная форма «<Название>» после аббревиатуры: «МЭУ ТД <Нижегородские
  //    Автокомпоненты>» — самый надёжный признак.
  const angle = plain.match(/[А-ЯЁA-Z]{2,}\s+[А-ЯЁA-Z]{2,}\s*<([^>]{3,80})>/);
  if (angle && angle[1]) {
    const c = angle[1].trim();
    if (!/^(mailto:|https?:|info@|crm@|www\.)/i.test(c) && !c.includes('@')) {
      out.company = c;
    }
  }

  // 2. Строка с ОПФ в конце письма.
  //
  // ВАЖНО (23.11.2026), две ошибки:
  //   а) regex должен допускать ОПФ В НАЧАЛЕ строки — «АО "Стройтрансгаз"».
  //      Первая версия требовала 2 символа перед ОПФ ({2,90}?), такая строка
  //      не находилась вовсе;
  //   б) `\b` в JavaScript НЕ работает с кириллицей — «АО» состоит из
  //      не-ASCII букв, и граница слова после них не распознаётся.
  //      Поэтому здесь НЕ используем \b: проверяем ОПФ как подстроку
  //      без границ, а от ложных срабатываний защищает длина и фильтр
  //      телефонов/адресов.
  if (!out.company) {
    const OPF = /(ООО|ОАО|ЗАО|ПАО|АО|ИП|МЭУ|НПК|ТД|ТДК|ГК|Групп|Холдинг)/i;
    // Строки, которые заведомо не название компании.
    const notCompany = /@|mailto|http|www\.|^(from|sent|to|subject|дата|кому|от|тема)\s*:/i;

    // Идём с КОНЦА: подпись в конце письма, а в шапке тоже бывают ОПФ
    // (например «To: ООО Ромашка»).
    for (let i = tail.length - 1; i >= 0; i--) {
      const l = tail[i];
      if (!l || l.length > 100) continue;
      if (notCompany.test(l)) continue;
      if (!OPF.test(l)) continue;
      // Отсекаем сам телефон.
      if (/^\+?[\d\s()-]{7,}$/.test(l)) continue;

      out.company = l
        .replace(/\b(тел|сот|моб|e-?mail|www)\b[\s.:]*.*$/i, '')
        // Убираем угловые скобки почтовых клиентов: «АО <Стройтрансгаз>»
        // → «АО Стройтрансгаз». Они не часть названия.
        .replace(/[<>]/g, ' ')
        .replace(/^["'«]+|["'»]+$|["']+$/g, '')
        .replace(/^[\s,;:.-]+|[\s,;:.-]+$/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim()
        .slice(0, 120) || null;
      if (out.company) break;
    }
  }

  // ── ИМЯ КОНТАКТА (D-451) ──────────────────────────────────────────
  // Нужно для склейки письма с заявкой из звонка, когда реквизитов нет:
  // в разговоре «Юрий» назвал только имя, и в письме тоже только оно.
  // Ищем «Имя Отчество» или «Имя» в подписи и в шапке пересылки
  // («11:35, Юрий Георгиевич (3660746@mail.ru)»).
  const NAME_RE = /\b([А-ЯЁ][а-яё]{2,15})(?:\s+([А-ЯЁ][а-яё]{2,15}))?/g;
  const NAME_STOP = /^(здравствуйте|добрый|пересылаемое|сообщение|тема|кому|копия|отправлено|вторник|среда|четверг|пятница|суббота|воскресенье|понедельник|января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря|общество|ограниченной|ответственностью|акционерное|публичное|непубличное)$/i;
  const nameSource = [lines.slice(-30).join('\n'), plain].join('\n');
  try {
    const m = nameSource.match(new RegExp(
      '(?:^|[\\s,(])([А-ЯЁ][а-яё]{2,15})(?:\\s+([А-ЯЁ][а-яё]{2,15}))?(?=[\\s,)<]|$)', 'gm'));
    if (m) {
      const parts = m.match(/\b[А-ЯЁ][а-яё]{2,15}\b/g) || [];
      // Первое слово, не попавшее в стоп-лист — это имя.
      const first = parts.find((w) => !NAME_STOP.test(w));
      if (first) {
        const idx = parts.indexOf(first);
        const second = parts[idx + 1] && !NAME_STOP.test(parts[idx + 1]) ? parts[idx + 1] : null;
        // Отчество отбрасываем: сравниваем по имени, «Юрий» == «Юрий Георгиевич».
        out.contactName = second && /(вич|вна|чна|ич)$/i.test(second) ? `${first} ${second}` : first;
      }
    }
  } catch (_) { /* имя опционально */ }

  return out;
}

/** Похоже ли название на нашу компанию — чтобы не принять себя за клиента. */
function looksLikeOurCompanyName(name) {
  return /а[зс]гард|asgard/i.test(String(name || ''));
}

async function createPreTenderFromEmail(emailId, options = {}) {
  // Проверяем что ещё нет заявки для этого email
  const exists = await db.query('SELECT id FROM pre_tender_requests WHERE email_id = $1', [emailId]);
  if (exists.rows.length) return { exists: true, id: exists.rows[0].id };

  // Получаем данные письма + связанный inbox_application (для определения настоящего клиента
  // в случае corporate_forward: forwarder не должен быть customer_name, нужен original_sender).
  // Симметрично логике в /api/inbox-applications/:id/to-pre-tender (Wave B fix).
  // extracted_customer_* — структурированные реквизиты клиента (название компании, ИНН и т.д.),
  // вытащенные AI-анализатором из карточки/подписи/печати. Используем их в первую очередь —
  // «АО НАК Азот» в customer_name полезнее, чем «karina@eurochem.ru».
  const emailRes = await db.query(`
    SELECT e.*,
           ia.source_kind, ia.source_email, ia.source_name,
           ia.original_sender_email, ia.original_sender_name,
           ia.extracted_customer_name, ia.extracted_customer_inn,
           ia.extracted_customer_contact_email, ia.extracted_customer_contact_person,
           ia.extracted_customer_phone, ia.extracted_customer_address,
           ia.ai_raw_json,
           -- D-287: без этих полей заголовок карточки падал в имя клиента,
           -- а тип работы и срок не доезжали до заявки вовсе.
           ia.ai_work_type, ia.ai_estimated_days, ia.ai_summary, ia.ai_color,
           ia.ai_recommendation, ia.ai_keywords
    FROM emails e
    LEFT JOIN inbox_applications ia ON ia.email_id = e.id
    WHERE e.id = $1
  `, [emailId]);
  if (!emailRes.rows.length) return null;
  const email = emailRes.rows[0];

  // Resolve customer (симметрично /api/inbox-applications/:id/to-pre-tender):
  // НИКОГДА не подставляем форвардера/внутреннего сотрудника как заказчика.
  // 30.06.2026 bug #3: у пересланных писем from_name/source_name — это наш
  // получатель (напр. Мохарин), а не клиент (ООО «СВС-Н»).
  const INTERNAL_DOMAINS = ['asgard-service.com', 'asgard-crm.ru', 'asgard-service.ru'];
  const isInternalEmail = (e) => {
    if (!e) return false;
    const at = String(e).toLowerCase().split('@')[1] || '';
    return INTERNAL_DOMAINS.some(d => at === d || at.endsWith('.' + d));
  };
  const isForward = email.source_kind === 'corporate_forward';

  // Внешний original_sender (не наш домен).
  const extSenderName  = isInternalEmail(email.original_sender_email) ? null : email.original_sender_name;
  const extSenderEmail = isInternalEmail(email.original_sender_email) ? null : email.original_sender_email;

  // original_sender_company AI кладёт только в ai_raw_json.
  let origCompany = null;
  try {
    const raw = typeof email.ai_raw_json === 'string' ? JSON.parse(email.ai_raw_json) : (email.ai_raw_json || null);
    origCompany = raw && raw.original_sender_company ? String(raw.original_sender_company).trim() : null;
  } catch (_) { /* битый json — игнор */ }

  // Имя заказчика: extracted → company из подписи → внешний original_sender →
  // (для НЕ-форварда) source_name/from_name.
  //
  // D-452: ПРИОРИТЕТ НАД ПЛАТЕЛЬЩИКОМ. ИИ кладёт в `extracted_customer_*`
  // реквизиты из ЛЮБОГО вложения — в том числе из карточки организации-
  // плательщика. Инцидент 27.11.2026, письмо #5876: клиент просил очистить
  // котёл (ГБУ «Моспортобъект», Юрий), а во вложении лежала банковская
  // карточка плательщика ООО «АРСЕНАЛ». Модель всё поняла верно («оплату
  // будет производить ООО «АРСЕНАЛ»»), но в extracted_customer_name
  // положила ИМЕННО ПЛАТЕЛЬЩИКА → заявка #1034 ушла в маркетплейс с чужим
  // заказчиком, и склейка со звонком #1033 не сработала (реквизиты «есть»).
  //
  // Правило: если ИИ дал компанию отправителя (`original_sender_company`),
  // она и есть клиент — это тот, кто написал письмо. extracted_* может её
  // уточнять, но не подменять на третье лицо.
  const senderCompany = origCompany ? String(origCompany).trim() : null;
  const extractedLooksLikePayer = !!(senderCompany && email.extracted_customer_name
    && String(email.extracted_customer_name).trim().toLowerCase() !== senderCompany.toLowerCase());
  let customerName = extractedLooksLikePayer
    ? senderCompany
    : (email.extracted_customer_name || senderCompany
      || extSenderName
      || (isForward ? '' : (email.source_name || email.from_name || '')));
  if (extractedLooksLikePayer) {
    console.log(`[pre-tender-service] email #${emailId}: заказчик = отправитель «${senderCompany}», а не «${String(email.extracted_customer_name).slice(0, 40)}» (похоже на плательщика из вложения)`);
  }
  // Email: extracted contact → внешний original_sender →
  // (для НЕ-форварда и НЕ внутреннего) source_email/from_email.
  let customerEmail = email.extracted_customer_contact_email
    || extSenderEmail
    || (isForward || isInternalEmail(email.source_email || email.from_email)
        ? ''
        : (email.source_email || email.from_email || ''));
  // ИНН тоже не берём у плательщика: иначе дедуп ищет не того клиента.
  let customerInn = extractedLooksLikePayer ? null : (email.extracted_customer_inn || null);

  // D-452: контактное лицо от ПЛАТЕЛЬЩИКА тоже нельзя. В письме #5876
  // extracted_customer_contact_person = «Алибекова Екатерина Валерьевна»
  // (контакт из карточки Арсенала), а реальный клиент — «Гранковский Юрий
  // Георгиевич». Из-за чужого контакта ломалась и склейка со звонком
  // (#1033: «Юрий» ≠ «Алибекова»), и карточка показывала не того человека.
  // Берём контакт отправителя — это тот, кто написал письмо.
  let senderPerson = null;
  try {
    const rawPerson = (typeof email.ai_raw_json === 'string'
      ? JSON.parse(email.ai_raw_json) : email.ai_raw_json) || null;
    if (rawPerson && rawPerson.original_sender_name) {
      senderPerson = String(rawPerson.original_sender_name).trim() || null;
    }
  } catch (_) { /* битый json — работаем без имени отправителя */ }
  if (!senderPerson && email.original_sender_name) {
    senderPerson = String(email.original_sender_name).trim() || null;
  }
  const payerPersonLooksForeign = !!(extractedLooksLikePayer && senderPerson
    && email.extracted_customer_contact_person
    && String(email.extracted_customer_contact_person).trim().toLowerCase()
      !== senderPerson.toLowerCase());
  const contactPerson = payerPersonLooksForeign
    ? senderPerson
    : (email.extracted_customer_contact_person || senderPerson || null);
  if (payerPersonLooksForeign) {
    console.log(`[pre-tender-service] email #${emailId}: контакт = отправитель «${senderPerson}», а не «${String(email.extracted_customer_contact_person).slice(0, 40)}» (контакт плательщика)`);
  }

  // D-448: помним исходную (до очистки) почту отправителя. Нужна ниже:
  // если свою почту мы отбросили как «нашу», запрос добора из справочника
  // не должен идти с ПУСТОЙ строкой — иначе `COALESCE(email,'') = ''`
  // совпадёт с любым клиентом без почты и подставит ЧУЖОЙ ИНН
  // (FAIL верификатора: PT #1031 «СВЕЗА Верхняя Синячиха» получила ИНН
  // 6670515447, принадлежащий ООО «САЙП»).
  const originalLookupEmail = String(customerEmail || '').trim();

  // ── ДОБОР ИЗ ПОДПИСИ ПИСЬМА (23.11.2026) ────────────────────────────
  //
  // ИНЦИДЕНТ: письмо #5733 от «Нижегородского автокомпонента». ИИ вернул
  // customer_name = «Лагунов Юрий Николаевич» (имя человека) и не извлёк
  // телефон, хотя в подписи было:
  //     МЭУ ТД <Нижегородские Автокомпоненты>
  //     сот. тел. +7 910 106-84-61
  //
  // Из-за этого дедупликация с заявкой #1024 (из звонка, где был только
  // телефон 79101068461) не сработала по всем трём ключам сразу, и создался
  // дубль #1027.
  //
  // Правим на двух уровнях: достаём из текста письма телефон и название
  // компании, если ИИ их пропустил или подставил имя человека.
  const sig = extractSignatureData(email.body_text || email.body_html || '');

  // Телефон: из подписи, если ИИ не дал.
  let customerPhone = email.extracted_customer_phone || sig.phone || null;

  // ── D-448: ОТСЕЧЬ СВОИ КОНТАКТЫ ИЗ ИДЕНТИЧНОСТИ КЛИЕНТА ──────────────
  //
  // ИНЦИДЕНТ (26.11.2026). Письмо #5877 (клиент GT-Engineering, мойка
  // теплообменников Carrier) ушло в заявку #1025 «СВЕЗА-ЛЕС»: телефон из
  // подписи Асгарда (+7 916 061-48-09, моб. Андросова) совпал с
  // `contact_phone` чужой карточки. Хуже — письмо #5550 создало карточку
  // #1021 с нашим названием и нашим ИНН 7736244785, и в неё вклеились
  // шесть писем ЛУКОЙЛа и СГ+.
  //
  // Наша подпись в пересланном письме — не реквизит заказчика. Убираем
  // свои телефон/почту/название/ИНН из ключей дедупликации и из полей
  // карточки. Письмо при этом НЕ выбрасываем: заявка создаётся, просто
  // без ложной идентичности (пустые поля РП заполнит из вложений).
  //
  // Фильтр применяется ДВАЖДЫ: сразу (чтобы не тратить Dadata на наше
  // название и не дать подписи подставить наш номер) и перед дедупом —
  // после добора из подписи и Dadata, которые могут вернуть наше имя снова.
  const own = require('../lib/own-contacts');
  try {
    await own.loadOwnContacts(db, { log: (m) => console.warn(m) });
  } catch (_) { /* фильтр не должен валить приём почты */ }

  const scrubOwnIdentity = (stage) => {
    if (customerPhone && own.isOwnPhone(customerPhone)) {
      console.log(`[pre-tender-service] email #${emailId} (${stage}): свой телефон ${customerPhone} отброшен`);
      customerPhone = null;
    }
    if (customerEmail && own.isOwnEmail(customerEmail)) {
      console.log(`[pre-tender-service] email #${emailId} (${stage}): своя почта ${customerEmail} отброшена`);
      customerEmail = null;
    }
    if (customerInn && own.isOwnInn(customerInn)) {
      console.log(`[pre-tender-service] email #${emailId} (${stage}): свой ИНН ${customerInn} отброшен`);
      customerInn = null;
    }
    if (customerName && own.isOwnName(customerName)) {
      console.log(`[pre-tender-service] email #${emailId} (${stage}): своё название «${customerName.slice(0, 44)}» отброшено`);
      customerName = null;
    }
  };
  scrubOwnIdentity('signature');

  // ── НОРМАЛИЗАЦИЯ ИМЕНИ, ПОХОЖЕГО НА «ОБЩЕСТВО С ОГРАНИЧЕННОЙ …» ──────
  //
  // ИНЦИДЕНТ (23.11.2026): заявка #1004 пришла с именем
  // «Общество с ограниченной ответственностью «Сколково инфраструктура»».
  // Префикс ОПФ занял первые 44 символа, и в списке карточка выглядела
  // безлико — «Общество с ограниченной ответственностью». Плюс ИИ не
  // извлёк ИНН, поэтому ни карточка, ни заявка не связались.
  //
  // Правим: длинную ОПФ-форму сворачиваем до короткой («ООО «Сколково
  // инфраструктура»»), а если ИНН нет — пробуем определить его по
  // названию через Dadata. Это делает дедупликацию рабочей: следующий
  // звонок того же клиента найдёт заявку по ИНН.
  if (/^\s*(общество с ограниченной ответственностью|публичное акционерное общество|акционерное общество|непубличное акционерное общество)/i.test(customerName)) {
    const short = customerName
      .replace(/^\s*общество с ограниченной ответственностью\s*/i, 'ООО ')
      .replace(/^\s*публичное акционерное общество\s*/i, 'ПАО ')
      .replace(/^\s*непубличное акционерное общество\s*/i, 'АО ')
      .replace(/^\s*акционерное общество\s*/i, 'АО ')
      .replace(/\s+/g, ' ')
      .trim();
    if (short.length >= 6) {
      console.log(`[pre-tender-service] email #${emailId}: имя сокращено «${customerName.slice(0, 44)}» → «${short.slice(0, 44)}»`);
      customerName = short;
    }
  }

  // ИНН через Dadata, если его нет, но название опознаваемо.
  if (!customerInn && customerName && customerName.length >= 6) {
    const core = customerName
      .replace(/^(ооо|оао|зао|пао|ао|ип)\s*/i, '')
      .replace(/[«»"'`]/g, '').trim();
    // Частичное название («Сколково инфраструктура») — Dadata находит
    // по нему. Совсем общие случаи не трогаем: ложный ИНН хуже пустого.
    if (core.split(/\s+/).filter((w) => w.length >= 4).length >= 2) {
      try {
        const dadata = require('./dadata');
        const hit = await dadata.suggestByQuery(customerName);
        if (hit && hit.inn && String(hit.inn).length >= 10) {
          customerInn = String(hit.inn);
          if (!customerPhone && hit.phone) customerPhone = hit.phone;
          if (!customerEmail && hit.email) customerEmail = hit.email;
          console.log(`[pre-tender-service] email #${emailId}: ИНН через Dadata → ${customerInn} (${String(hit.name || '').slice(0, 40)})`);
        }
      } catch (ddErr) {
        console.warn(`[pre-tender-service] email #${emailId}: Dadata по названию:`, ddErr.message);
      }
    }
  }

  // ── ДОБОР ИЗ СПРАВОЧНИКА КЛИЕНТОВ (23.11.2026) ──────────────────────
  //
  // ИНЦИДЕНТ: заявка #1028 «Стройтрансгаз». Клиент звонил 19.11 (звонок
  // #3325) — тогда создалась карточка клиента #6849 с телефоном
  // 79371420552 и ИНН 5700000164. Через 4 дня пришло письмо, заявка
  // создалась с ПУСТЫМИ ИНН и телефоном, хотя почта
  // i.gavrilova@stroytransgaz.com уже была в карточке клиента.
  //
  // Последствие: следующее обращение снова НЕ найдёт эту заявку —
  // сравнивать не по чему. Именно так и плодятся дубли.
  //
  // Поэтому: пустые ИНН или телефон добираем из справочника по почте
  // (или по домену почты, если адрес личный).
  //
  // D-448 (FAIL верификатора): запрос нельзя выполнять с ПУСТОЙ строкой —
  // `LOWER(COALESCE(email,'')) = LOWER('')` истинно для любого клиента без
  // почты, и добор подставлял ЧУЖИЕ ИНН/телефон самому новому такому клиенту.
  // Теперь: ищем по очищенной почте, а если её отбросили как нашу — по
  // исходной, но ТОЛЬКО когда исходная не наша; иначе добора нет вовсе.
  // D-448 (FAIL верификатора): сравнение по ДОМЕНУ почты подставляло чужой ИНН.
  // Для корпоративного домена это разумно (все @stroytransgaz.com — одна
  // компания), но на бесплатных доменах совпадает что угодно: на проде
  // mail.ru — 49 клиентов, yandex.ru — 19. Живое письмо #5782
  // (alexsandr.skachkov@yandex.ru) получало ИНН 6101006049 чужой фирмы.
  // Теперь домен-ветка работает только для НЕ публичных доменов.
  const PUBLIC_MAIL_DOMAINS = new Set([
    'mail.ru', 'yandex.ru', 'ya.ru', 'gmail.com', 'googlemail.com',
    'bk.ru', 'list.ru', 'inbox.ru', 'internet.ru', 'rambler.ru',
    'icloud.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'me.com',
    'protonmail.com', 'proton.me', 'tut.by', 'mail.by', 'ukr.net'
  ]);
  const lookupEmail = String(customerEmail || '').trim()
    || (own.isOwnEmail(originalLookupEmail) ? '' : String(originalLookupEmail || '').trim());
  const lookupDomain = String(lookupEmail).split('@')[1] || '';
  const allowDomainMatch = !!lookupDomain && !PUBLIC_MAIL_DOMAINS.has(lookupDomain.toLowerCase());
  if ((!customerInn || !customerPhone) && lookupEmail) {
    try {
      const cust = await db.query(
        `SELECT id, inn, phone
           FROM customers
          WHERE (LOWER(COALESCE(email, '')) = LOWER($1)
                 OR ($2::boolean
                     AND COALESCE(email, '') <> ''
                     AND LOWER(SPLIT_PART(email, '@', 2)) = LOWER(SPLIT_PART($1, '@', 2))))
            AND (COALESCE(inn, '') <> '' OR COALESCE(phone, '') <> '')
          ORDER BY (LOWER(COALESCE(email, '')) = LOWER($1)) DESC, created_at DESC
          LIMIT 1`,
        [lookupEmail, allowDomainMatch]
      );
      if (cust.rows.length) {
        const c = cust.rows[0];
        if (!customerInn && c.inn) {
          customerInn = c.inn;
          console.log(`[pre-tender-service] email #${emailId}: ИНН из карточки клиента #${c.id} → ${c.inn}`);
        }
        if (!customerPhone && c.phone) {
          customerPhone = c.phone;
          console.log(`[pre-tender-service] email #${emailId}: телефон из карточки клиента #${c.id} → ${c.phone}`);
        }
      }
    } catch (custErr) {
      console.warn(`[pre-tender-service] email #${emailId}: добор из customers не удался:`, custErr.message);
    }
  }

  // Название: если ИИ дал похоже на ФИО человека (3 слова, все с большой
  // буквы, без ОПФ) — предпочитаем компанию из подписи.
  const aiNameLooksPersonal = (() => {
    const s = String(customerName || '').trim();
    if (!s) return true;
    // ОПФ в названии — точно компания.
    if (/(ооо|оао|зао|пао|ао|ип|мэу|тд|нпк|груп|холдинг|завод|комбинат|сервис)/i.test(s)) return false;
    // Три слова, каждое с заглавной — похоже на ФИО.
    const w = s.split(/\s+/);
    const capWords = w.filter((x) => /^[А-ЯЁA-Z]/.test(x)).length;
    return w.length >= 2 && w.length <= 4 && capWords === w.length;
  })();

  if (sig.company && (aiNameLooksPersonal || !customerName)) {
    // Компания из подписи: не наша, не пустая.
    if (!isInternalEmail(customerEmail) && !looksLikeOurCompanyName(sig.company)) {
      const prev = customerName;
      customerName = sig.company;
      if (prev && prev !== sig.company) {
        console.log(`[pre-tender-service] email #${emailId}: название из подписи «${sig.company}» вместо «${prev}»`);
      }
    }
  }

  // Добиваем официальное название через Dadata, если так и не определили
  // (есть только ИНН / корпоративная почта). Non-fatal: ошибка → оставляем как есть.
  if (!customerName) {
    try {
      const dadata = require('./dadata');
      const hit = await dadata.resolveCustomer({
        inn: customerInn,
        email: customerEmail,
        hint: origCompany
      });
      if (hit && hit.name) {
        customerName = hit.name;
        if (!customerInn && hit.inn) customerInn = hit.inn;
        console.log(`[pre-tender-service] email #${emailId}: customer resolved via Dadata → "${hit.name}" (inn=${hit.inn})`);
      }
    } catch (ddErr) {
      console.warn(`[pre-tender-service] Dadata resolve failed for email #${emailId}:`, ddErr.message);
    }
  }

  // ── ДЕДУПЛИКАЦИЯ С ЗАЯВКОЙ ИЗ ЗВОНКА (17.11.2026) ──
  //
  // Жалоба: «У нас создалась вчера заявка по ООО Хартия из звонка, сегодня
  // они прислали документы на почту. Почему заявки не связались, а
  // дублировались? Теперь у нас 2 заявки от Хартии».
  //
  // Причина: дедупликация была ТОЛЬКО на стороне звонков
  // (call-analyzer.findOpenPreTenderForClient). При создании заявки из письма
  // никто не проверял, есть ли уже открытая заявка по этому клиенту.
  //
  // Теперь: если по этому ИНН / телефону / названию уже есть открытая заявка
  // из звонка за последние 30 дней — дописываем письмо в неё, а не создаём
  // дубль. Заявка получает ИНН и контакты из письма (в звонке их часто нет).
  let existingFromCall = null;

  try {
    // ВАЖНО (23.11.2026): пустые ключи НЕ должны считаться совпадением.
    // Было: `customer_inn = $1` при обоих NULL давало NULL, но если бы ИНН
    // был пустой строкой — склеило бы ВСЕ заявки без ИНН в одну. И телефон
    // брался только из extracted_customer_phone, который ИИ часто не
    // заполняет (письмо #5733: телефон был в подписи, а поле пустое).
    // Теперь телефон — с добором из подписи, и каждое условие требует
    // НЕПУСТОГО значения на обеих сторонах.
    //
    // D-448: перед сборкой ключей отсекаем свои контакты ПОВТОРНО — добор
    // из подписи и Dadata мог вернуть наше название/телефон обратно.
    scrubOwnIdentity('dedup');

    const phone10 = String(customerPhone || '')
      .replace(/\D/g, '').slice(-10);
    const matches = [];
    const params = [];
    if (customerInn && String(customerInn).trim()) {
      params.push(String(customerInn).trim());
      matches.push(`(customer_inn IS NOT NULL AND TRIM(customer_inn) <> '' AND customer_inn = $${params.length})`);
    }
    if (phone10.length === 10) {
      params.push(phone10);
      matches.push(`(right(regexp_replace(COALESCE(contact_phone, ''), '\\D', '', 'g'), 10) = $${params.length})`);
    }
    if (customerName && String(customerName).trim()) {
      params.push(String(customerName).trim());
      // ТОЧНОЕ совпадение названия.
      matches.push(`(LOWER(TRIM(customer_name)) = LOWER($${params.length}))`);

      // ── D-453: КОРНЕВОЙ ПОИСК УДАЛЁН ─────────────────────────────────
      //
      // Здесь был нечёткий матч по первым 8 символам самого длинного слова:
      //   `LOWER(customer_name) LIKE '%' || core || '%'`
      // Задумывался для «Нижегородский автокомпонент» ~ «Нижегородские
      // Автокомпоненты», а на деле склеивал РАЗНЫХ клиентов.
      //
      // Почему корень оказывался мусорным: ОПФ вырезалась регуляркой с `\b`,
      // а `\b` в JavaScript НЕ распознаёт кириллицу как слово. Поэтому
      // «Общество с ограниченной ответственностью …» не очищалось, и самым
      // длинным словом становилось «ответственностью» → корень «ответств».
      // По нему совпадали 9 РАЗНЫХ организаций (Асгард-Сервис, Газпром
      // нефтехим Салават, Каргилл, СВЕЗА-ЛЕС, Сколково, Аэродом…).
      // 27.11.2026 письмо #5877 (ДЖИ ТИ ИНЖИНИРИНГ) приклеилось к #1035
      // (ВМС Инжиниринг) по корню «инжинири».
      //
      // Ложная склейка хуже дубля: данные одного клиента уходят в карточку
      // другого. Склейка по названию остаётся только точной — а нечёткое
      // сравнение выполняет SQL-функция company_names_match (V513), где
      // ОПФ вырезается корректно на стороне Postgres.
    }

    if (matches.length) {
      params.push(Number(options.dedupWindowDays) || 30);
      const dup = await db.query(
        `SELECT id, customer_inn, contact_phone, work_description
           FROM pre_tender_requests pt
          WHERE COALESCE(status, '') NOT IN ('rejected', 'expired')
            AND created_tender_id IS NULL
            AND created_at >= NOW() - ($${params.length}::int * INTERVAL '1 day')
            -- D-448: карточка, выброшенная в КОРЗИНУ канбана, — не «живая»
            -- заявка. 26.11.2026 письмо #5877 приклеилось к #1025, которую
            -- Путков убрал в trash ещё 23.11: текст клиента ушёл в мусор,
            -- а клиенту ушло «заявка создана».
            --
            -- ВАЖНО (FAIL верификатора): нельзя брать is_closed = true —
            -- этот флаг ставится и при обычном закрытии (approved и др.)
            -- и отсекал 14 из 19 живых заявок за 30 дней. Признак именно
            -- корзины — current_main_status = 'trash'. И только если у
            -- заявки НЕТ открытой карточки: если РП завёл её заново,
            -- заявка живая, склеивать в неё можно.
            AND NOT (
              EXISTS (
                SELECT 1 FROM personal_kanban_cards c
                 WHERE c.entity_kind = 'pre_tender'
                   AND c.entity_id = pt.id
                   AND c.current_main_status = 'trash'
              )
              AND NOT EXISTS (
                SELECT 1 FROM personal_kanban_cards c2
                 WHERE c2.entity_kind = 'pre_tender'
                   AND c2.entity_id = pt.id
                   AND c2.is_closed = false
              )
            )
            AND (${matches.join(' OR ')})
          ORDER BY created_at DESC
          LIMIT 1`,
        params
      );
      if (dup.rows.length) existingFromCall = dup.rows[0];
    }
  } catch (dupErr) {
    console.warn(`[pre-tender-service] email #${emailId}: dedup check failed:`, dupErr.message);
  }

  // ── D-451: склейка письма с заявкой ИЗ ЗВОНКА по смыслу ──────────────
  //
  // Обычный дедуп выше работает по реквизитам (ИНН, телефон, почта,
  // название). У письма без реквизитов их нет — клиент назвал организацию
  // голосом, в письме только имя и модель оборудования. Именно так
  // #5876 (письмо Юрия про котёл Vitomax) не нашёл звонок #1033, хотя
  // это один и тот же лид: в разговоре оператор сам попросил «напишите нам».
  //
  // Ищем только если реквизитов нет (иначе обычный дедуп уже сработал бы)
  // и только среди заявок из звонка. Условия жёсткие: совпадение модели
  // оборудования + уникальность кандидата. Неоднозначно — не склеиваем.
  // D-452: условие «нет реквизитов» больше НЕ обязательно. Реквизиты могут
  // быть, но принадлежать третьему лицу (плательщику из вложения) — тогда
  // обычный дедуп ищет не того клиента, а устное обращение остаётся
  // ненайденным. Поэтому fuzzy-склейка запускается всегда, когда обычный
  // дедуп ничего не нашёл, но её собственные условия остаются жёсткими
  // (модель оборудования + имя + уникальность кандидата).
  if (!existingFromCall) {
    try {
      const { findSpokenPreTenderForEmail } = require('./pre-tender-fuzzy-link');
      const spoken = await findSpokenPreTenderForEmail(db, {
        // D-452: имя отправителя, а не контакт плательщика из вложения —
        // иначе сверка «Алибекова» против «Юрий» всегда даёт отказ.
        contactName: contactPerson || (sig && sig.contactName) || '',
        text: [
          email.subject,
          email.body_text,
          email.work_title,
          email.ai_work_type,
          email.ai_summary
        ].filter(Boolean).join('\n')
      });
      if (spoken && spoken.id) {
        console.log(`[pre-tender-service] email #${emailId}: склейка с заявкой из звонка #${spoken.id} по совпадению (${spoken.reason})`);
        existingFromCall = { id: spoken.id, customer_inn: null, contact_phone: null, work_description: null };
      }
    } catch (fzErr) {
      console.warn(`[pre-tender-service] email #${emailId}: fuzzy link failed:`, fzErr.message);
    }
  }

  if (existingFromCall) {
    const ptId = existingFromCall.id;
    try {
      // D-448 (FAIL верификатора, раунд 3): помечаем письмо как принятое.
      // Раньше ветка склейки НЕ писала emails.pre_tender_id, поэтому при
      // повторном разборе (сбой после склейки, resetSkippedEmails) верхний
      // guard `WHERE email_id = $1` не срабатывал: письмо приклеивалось
      // второй раз и клиенту уходила ВТОРАЯ отбивка.
      const alreadyLinked = await db.query(
        'SELECT pre_tender_id FROM emails WHERE id = $1', [emailId]);
      if (alreadyLinked.rows[0] && alreadyLinked.rows[0].pre_tender_id) {
        console.log(`[pre-tender-service] email #${emailId}: уже приклеено к #${alreadyLinked.rows[0].pre_tender_id}, повторно не обрабатываем`);
        return { exists: true, id: alreadyLinked.rows[0].pre_tender_id };
      }

      // Дописываем письмо в существующую заявку: текст, вложения, контакты.
      const note = `\n\nПисьмо ${new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })}
От: ${email.source_name || email.from_name || ''} <${email.source_email || email.from_email || ''}>
Тема: ${email.subject || '(без темы)'}`;
      await db.query(
        `UPDATE pre_tender_requests
            SET work_description = COALESCE(NULLIF(work_description, ''), '') || $2,
                customer_inn   = COALESCE(NULLIF(customer_inn, ''), $3),
                customer_email = COALESCE(NULLIF(customer_email, ''), $4),
                contact_person = COALESCE(NULLIF(contact_person, ''), $5),
                contact_phone  = COALESCE(NULLIF(contact_phone, ''), $6),
                email_id       = COALESCE(email_id, $7),
                has_documents  = true,
                updated_at     = NOW()
          WHERE id = $1`,
        [
          ptId, note, customerInn || null, customerEmail || null,
          // D-452: контакт отправителя, если extracted_* описывает плательщика.
          contactPerson,
          // D-448: как и в INSERT — очищенный телефон, не сырой из письма.
          customerPhone || null, emailId,
        ]
      );
      // D-448: фиксируем связь письма с заявкой. Без этого повторный разбор
      // снова «приклеивал» письмо и слал вторую отбивку. Поле одно, поэтому
      // пишем его отдельным UPDATE, а не в общий SET.
      try {
        await db.query(
          'UPDATE emails SET pre_tender_id = COALESCE(pre_tender_id, $1) WHERE id = $2',
          [ptId, emailId]);
      } catch (markErr) {
        console.warn(`[pre-tender-service] email #${emailId}: mark pre_tender_id failed:`, markErr.message);
      }
      console.log(`[pre-tender-service] email #${emailId}: привязано к существующей заявке #${ptId} (без дубля)`);
    } catch (linkErr) {
      console.warn(`[pre-tender-service] email #${emailId}: link to #${ptId} failed:`, linkErr.message);
    }
    return { exists: true, id: ptId, linked: true };
  }

  // Создаём заявку с данными из письма
  const assignedTo = options.assignedTo || null;

  // D-204: work_description раньше брался строго из body_text. У писем, которые
  // приходят только в HTML (Яндекс/Fwd), body_text пуст — и карточка РП получала
  // пустое «что делать». Теперь: body_text → текст из body_html → AI-конспект.
  const { bestEmailText } = require('./email-text');
  const workDescription = (
    bestEmailText(email)
    || email.ai_summary
    || ''
  ).slice(0, 2000);

  // V416: заголовок карточки — короткий, от ИИ. Раньше в title уезжал весь
  // work_description (до 2000 знаков) и «Отправлено из мобильной Яндекс Почты».
  //
  // D-287 (прод 19.10.2026, письмо #4894): заголовок стал «ООО «Велесстрой»» —
  // просто ИМЯ КЛИЕНТА вместо того, что за работа. Причина: `email.work_title`
  // в письмах не существует (он есть только в pre_tender_requests), поэтому
  // выражение падало в `[ai_work_type, customerName].join(' · ')`, где
  // ai_work_type тоже не пришёл с уровня письма — оставался только клиент.
  // Теперь: приоритет — ai_work_type из РАЗБОРА письма, затем заявка, затем
  // название клиента как последний резерв (лучше хоть что-то, чем пусто).
  const aiWorkType = String(email.ai_work_type || email.work_type || '').trim();
  const subjectClean = String(email.subject || '')
    .replace(/^\s*(Fwd?|Переслано|Re)\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  const workTitle = (email.work_title || '').trim()
    || aiWorkType.slice(0, 200)
    || subjectClean.slice(0, 200)
    || customerName
    || null;

  const ins = await db.query(`
    INSERT INTO pre_tender_requests (
      email_id, source_type,
      customer_name, customer_email, customer_inn,
      contact_person, contact_phone,
      work_description,
      ai_summary, ai_color, ai_recommendation,
      has_documents,
      status, created_by, assigned_to,
      work_title, ai_work_type
    ) VALUES (
      $1, 'email',
      $2, $3, $4,
      $5, $6,
      $7,
      $8, $9, $10,
      $11,
      'new', $12, $13,
      $14, $15
    )
    RETURNING id
  `, [
    emailId,
    customerName,
    customerEmail,
    customerInn,
    // D-452: то же — контакт не от плательщика.
    contactPerson,
    // D-448: пишем ОЧИЩЕННЫЙ телефон, а не сырой из письма. Раньше сюда уходил
    // `email.extracted_customer_phone`, поэтому наш номер из подписи попадал
    // в `contact_phone` навсегда — и оттуда снова участвовал в дедупе звонков
    // (`find_duplicate_pre_tender` сравнивает norm_phone10(contact_phone)),
    // то есть исходная жалоба просто переезжала на другой вход.
    customerPhone || null,
    workDescription,
    email.ai_summary || null,
    email.ai_color || 'yellow',
    email.ai_recommendation || null,
    email.has_attachments || false,
    email.sent_by_user_id || null,
    assignedTo,
    workTitle,
    email.ai_work_type ? String(email.ai_work_type).slice(0, 200) : null
  ]);

  const preTenderId = ins.rows[0].id;

  const { ensureDocumentFolders } = require('./pre-tender-doc-folders');
  await db.query(
    'UPDATE pre_tender_requests SET document_folders = $1 WHERE id = $2',
    [JSON.stringify(ensureDocumentFolders(null)), preTenderId]
  );

  if (assignedTo && !options.skipKanban) {
    try {
      await assignPreTenderToPm(preTenderId, assignedTo, options.assignedBy || null, options.assignNote);
    } catch (kbErr) {
      console.warn(`[PreTender] kanban card for #${preTenderId} → PM #${assignedTo} failed:`, kbErr.message);
    }
  }

  // Обратная ссылка
  await db.query('UPDATE emails SET pre_tender_id = $1 WHERE id = $2', [preTenderId, emailId]);

  console.log(`[PreTender] Created pre-tender #${preTenderId} from email #${emailId}`);
  return { exists: false, id: preTenderId };
}

// ── Извлечение текста из вложений (PDF, DOCX) ───────────────────────

const MAX_TEXT_PER_FILE = 10000;  // chars per file
const MAX_TEXT_TOTAL = 45000;     // D-292: было 30000 — ТЗ с объёмами не влезало в контекст
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB
const MAX_IMAGE_SIZE = 5 * 1024 * 1024; // 5 MB for vision
// D-292: ZIP с КД/ТЗ — 13 МБ и больше. Раньше такой архив МОЛЧА выкидывался
// (size > MAX_FILE_SIZE → null), и AI не видел объёмов, которые лежат внутри.
const MAX_ZIP_SIZE = 40 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 8;
const MAX_ZIP_ENTRY_TEXT = 7000;

// Типы файлов, поддерживающие мультимодальную отправку (изображения)
const IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

async function extractTextFromFile(filePath, mimeType) {
  try {
    const absPath = path.join(__dirname, '..', '..', filePath);
    if (!fs.existsSync(absPath)) return null;
    const stats = fs.statSync(absPath);
    const isZip = mimeType === 'application/zip' || String(filePath || '').toLowerCase().endsWith('.zip');
    // D-292: ZIP до 40 МБ (КД с чертежами), остальное — прежний лимит 10 МБ.
    if (stats.size > (isZip ? MAX_ZIP_SIZE : MAX_FILE_SIZE)) {
      console.warn(`[PreTender] skip attachment (too big): ${filePath} ${stats.size} b`);
      return null;
    }

    const buf = fs.readFileSync(absPath);
    const lc = (filePath || '').toLowerCase();

    // PDF
    if (mimeType === 'application/pdf' || lc.endsWith('.pdf')) {
      const pdfParse = require('pdf-parse');
      const result = await pdfParse(buf);
      return result.text ? result.text.slice(0, MAX_TEXT_PER_FILE) : null;
    }

    // DOCX — mammoth (быстро, без внешних процессов).
    if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        || lc.endsWith('.docx')) {
      try {
        const mammoth = require('mammoth');
        const result = await mammoth.extractRawText({ buffer: buf });
        if (result && result.value) return result.value.slice(0, MAX_TEXT_PER_FILE);
      } catch (e) {
        // битый docx — пробуем LibreOffice ниже
        console.warn('[PreTender] mammoth failed, fallback to libreoffice:', e.message);
      }
    }

    // D-297: старый .doc / .rtf / .odt. mammoth умеет ТОЛЬКО .docx — на .doc он
    // падал с «Could not find the body element: are you sure this is a docx file?»
    // и карточка клиента (название, ИНН, телефон) не читалась вообще.
    // Конвертируем через LibreOffice: --convert-to txt.
    if (mimeType === 'application/msword' || lc.endsWith('.doc')
        || lc.endsWith('.rtf') || lc.endsWith('.odt')) {
      return extractTextViaLibreOffice(absPath, 'txt:Text');
    }

    // XLSX / XLS — извлекаем данные из таблиц
    if (mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        || mimeType === 'application/vnd.ms-excel'
        || lc.endsWith('.xlsx') || lc.endsWith('.xls')) {
      try {
        const ExcelJS = require('exceljs');
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(buf);
        const lines = [];
        workbook.eachSheet((sheet, sheetId) => {
          if (sheetId > 3) return; // max 3 sheets
          lines.push(`[Лист: ${sheet.name}]`);
          let rowCount = 0;
          sheet.eachRow((row, rowNum) => {
            if (rowCount++ > 200) return; // max 200 rows
            const vals = [];
            row.eachCell((cell) => {
              // D-204: cell.text у ExcelJS дергает toString на null → TypeError.
              // Читаем только value (как в ai-email-analyzer.js).
              let v = null;
              try { v = cell.value; } catch (_) { v = null; }
              if (v !== null && v !== undefined && typeof v === 'object' && v.text != null) v = v.text;
              if (v !== null && v !== undefined && v !== '') vals.push(String(v).trim());
            });
            if (vals.length) lines.push(vals.join(' | '));
          });
        });
        const text = lines.join('\n');
        return text ? text.slice(0, MAX_TEXT_PER_FILE) : null;
      } catch (xlErr) {
        console.warn('[PreTender] XLSX extraction error:', xlErr.message);
        return null;
      }
    }

    // D-292: ZIP (КД, ТЗ, чертежи). Раньше архив вообще не читался — AI получал
    // только имя файла, поэтому объёмы из чертежей не попадали в карточку.
    if (mimeType === 'application/zip' || lc.endsWith('.zip')) {
      return await extractTextFromZip(buf);
    }

    return null;
  } catch (err) {
    console.warn('[PreTender] Text extraction error:', filePath, err.message);
    return null;
  }
}

/**
 * D-297: извлечь текст старых форматов (.doc/.rtf/.odt) через LibreOffice.
 * Отдельно от OfficeToPdf, потому что здесь нужен txt, а не PDF.
 * Возвращает null при любой проблеме — вызывающий не падает.
 */
function extractTextViaLibreOffice(absPath, filter) {
  const lo = require('./libreoffice');
  const tmpDir = `/tmp/pkdoc_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const profile = `${tmpDir}/prof`;
  try {
    fs.mkdirSync(profile, { recursive: true });
    const bin = lo.findBinarySync();
    if (!bin) return null;
    // ── Безопасный синхронный запуск (инцидент 28–29.11.2026) ─────────────
    // spawnSync с таймаутом убивал только обёртку: soffice.bin оставался жив
    // с PPID=1 и копил память. runSofficeSync после каждого вызова добивает
    // всё по уникальному профилю.
    const r = lo.runSofficeSync(bin, [
      ...lo.baseArgs(profile),
      '--convert-to', filter || 'txt:Text',
      '--outdir', tmpDir, absPath,
    ], { timeoutMs: 60000, env: { ...process.env, HOME: '/tmp' }, sweepMarker: profile });
    if (r.status !== 0) {
      console.warn('[PreTender] libreoffice text convert failed:', String(r.stderr || '').slice(0, 200));
      return null;
    }
    const baseNoExt = path.basename(absPath, path.extname(absPath));
    let outFile = path.join(tmpDir, baseNoExt + '.txt');
    if (!fs.existsSync(outFile)) {
      const list = fs.readdirSync(tmpDir).filter((f) => /\.txt$/i.test(f));
      if (!list.length) return null;
      outFile = path.join(tmpDir, list[0]);
    }
    const text = fs.readFileSync(outFile, 'utf8');
    // LibreOffice иногда пишет BOM — срезаем.
    const clean = text.replace(/^\uFEFF/, '').trim();
    return clean ? clean.slice(0, MAX_TEXT_PER_FILE) : null;
  } catch (e) {
    console.warn('[PreTender] libreoffice text convert error:', e.message);
    return null;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

/**
 * D-292: текст из ZIP — по первым N файлам.
 * Берём только извлекаемые расширения (PDF/DOCX/XLSX/TXT). Имена из CP866
 * (русские архивы Windows) декодируются, иначе в промпт уходил мусор.
 */
async function extractTextFromZip(buf) {
  let AdmZip;
  try { AdmZip = require('adm-zip'); } catch (_) { return null; }

  // Имя записи в cp866 (Windows-архивы без UTF-8-флага) → читаемый текст.
  const decodeName = (entry) => {
    const raw = entry.rawEntryName;
    const flags = (entry.header && entry.header.flags) || 0;
    if (raw && raw.length && !(flags & 0x800) && raw.some((b) => b >= 0x80)) {
      try {
        const d = new TextDecoder('ibm866').decode(raw);
        if (d && !d.includes('\uFFFD')) return d;
      } catch (_) { /* нет cp866 — оставляем как есть */ }
    }
    return entry.entryName || '';
  };

  try {
    const zip = new AdmZip(buf);
    const entries = zip.getEntries()
      .filter((e) => !e.isDirectory)
      .map((e) => ({ e, name: decodeName(e) }))
      .filter((x) => /\.(pdf|docx?|xlsx?|txt|csv|md)$/i.test(x.name))
      .filter((x) => ((x.e.header && x.e.header.size) || 0) <= MAX_FILE_SIZE)
      .slice(0, MAX_ZIP_ENTRIES);

    const chunks = [];
    for (const { e, name } of entries) {
      try {
        const data = e.getData();
        const ext = String(path.extname(name) || '').toLowerCase();
        let text = null;

        if (ext === '.pdf') {
          const pdfParse = require('pdf-parse');
          const parsed = await pdfParse(data);
          text = parsed && parsed.text ? parsed.text : null;
        } else if (ext === '.docx') {
          const mammoth = require('mammoth');
          const parsed = await mammoth.extractRawText({ buffer: data });
          text = parsed && parsed.value ? parsed.value : null;
        } else if (ext === '.xlsx' || ext === '.xls') {
          const XLSX = require('xlsx');
          const wb = XLSX.read(data, { type: 'buffer' });
          const lines = [];
          wb.SheetNames.slice(0, 3).forEach((sn) => {
            const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, blankrows: false });
            rows.slice(0, 150).forEach((r) => {
              const line = (r || []).map((c) => (c == null ? '' : String(c))).join(' ').trim();
              if (line) lines.push(line);
            });
          });
          text = lines.length ? lines.join('\n') : null;
        } else {
          text = data.toString('utf8');
        }

        if (text && text.trim()) {
          chunks.push(`--- «${name}» ---\n${String(text).slice(0, MAX_ZIP_ENTRY_TEXT)}`);
        }
      } catch (inner) {
        console.warn('[PreTender] ZIP entry extract failed:', name, inner.message);
      }
    }

    return chunks.length ? chunks.join('\n\n').slice(0, MAX_TEXT_PER_FILE) : null;
  } catch (e) {
    console.warn('[PreTender] ZIP extract failed:', e.message);
    return null;
  }
}

/**
 * Подготовить изображения для мультимодального AI-запроса (Claude Vision)
 * Возвращает массив content blocks для messages API
 */
function prepareImageBlocks(filePath, mimeType) {
  try {
    const absPath = path.join(__dirname, '..', '..', filePath);
    if (!fs.existsSync(absPath)) return null;
    const stats = fs.statSync(absPath);
    if (stats.size > MAX_IMAGE_SIZE) return null;
    if (!IMAGE_MIMES.includes(mimeType)) return null;

    const buf = fs.readFileSync(absPath);
    const base64 = buf.toString('base64');
    return {
      type: 'image',
      source: { type: 'base64', media_type: mimeType, data: base64 }
    };
  } catch (err) {
    console.warn('[PreTender] Image preparation error:', filePath, err.message);
    return null;
  }
}

// ── AI-анализ заявки ─────────────────────────────────────────────────

async function analyzePreTender(preTenderId) {
  const ptRes = await db.query(`
    SELECT pt.*, e.subject, e.body_text, e.from_email, e.from_name, e.email_date, e.email_type
    FROM pre_tender_requests pt
    LEFT JOIN emails e ON e.id = pt.email_id
    WHERE pt.id = $1
  `, [preTenderId]);

  if (!ptRes.rows.length) throw new Error('Заявка не найдена');
  const pt = ptRes.rows[0];

  // Получаем вложения и извлекаем текст из PDF/DOCX + изображения для Vision
  let attachmentTexts = 'Вложений нет';
  const extractedTexts = [];
  const imageBlocks = []; // для мультимодального запроса Claude Vision
  let totalExtracted = 0;

  if (pt.email_id) {
    const attRes = await db.query(
      'SELECT original_filename, mime_type, size, file_path FROM email_attachments WHERE email_id = $1',
      [pt.email_id]
    );
    if (attRes.rows.length) {
      const parts = [];
      for (const a of attRes.rows) {
        parts.push(`${a.original_filename} (${a.mime_type}, ${Math.round((a.size || 0) / 1024)} КБ)`);
        if (a.file_path) {
          // Изображения — собираем для мультимодального запроса
          if (IMAGE_MIMES.includes(a.mime_type) && imageBlocks.length < 5) {
            const imgBlock = prepareImageBlocks(a.file_path, a.mime_type);
            if (imgBlock) imageBlocks.push(imgBlock);
          }
          // Текстовые документы — извлекаем текст
          if (totalExtracted < MAX_TEXT_TOTAL && !IMAGE_MIMES.includes(a.mime_type)) {
            const text = await extractTextFromFile(a.file_path, a.mime_type);
            if (text) {
              extractedTexts.push(`--- Содержимое «${a.original_filename}» ---\n${text}`);
              totalExtracted += text.length;
            }
          }
        }
      }
      attachmentTexts = parts.join('\n');
    }
  }

  // Также проверяем вручную загруженные документы
  const manualDocs = Array.isArray(pt.manual_documents) ? pt.manual_documents : [];
  for (const doc of manualDocs) {
    if (doc.path) {
      // Изображения
      if (IMAGE_MIMES.includes(doc.mime_type) && imageBlocks.length < 5) {
        const imgBlock = prepareImageBlocks(doc.path, doc.mime_type);
        if (imgBlock) imageBlocks.push(imgBlock);
      }
      // Текстовые документы
      if (totalExtracted < MAX_TEXT_TOTAL && !IMAGE_MIMES.includes(doc.mime_type)) {
        const text = await extractTextFromFile(doc.path, doc.mime_type);
        if (text) {
          extractedTexts.push(`--- Содержимое «${doc.original_name || doc.filename}» ---\n${text}`);
          totalExtracted += text.length;
        }
      }
    }
  }

  // Получаем загрузку
  const workloadInfo = await getWorkloadInfo();

  // D-298: обогащение данными об оборудовании. Заявка часто содержит только
  // модель («котёл Viessmann Vitomax 100HS», «АВО АВГ-75»), а объёмы (площадь
  // поверхности нагрева, объём воды) есть в паспорте — его можно найти по модели.
  // Раньше AI видел только текст письма и писал «объём не указан».
  const equipResearch = await researchEquipment(pt);

  // Формируем сообщение
  const emailType = pt.email_type === 'direct_request' ? 'Прямой запрос' : 'Тендерная площадка';
  const userMessage = `ВХОДЯЩАЯ ЗАЯВКА:

От: ${pt.from_name || pt.customer_name || '?'} <${pt.from_email || pt.customer_email || '?'}>
Тема: ${pt.subject || '(без темы)'}
Дата: ${pt.email_date || pt.created_at || '?'}
Тип: ${emailType}

ТЕКСТ ПИСЬМА:
${pt.body_text || pt.work_description || 'Текст отсутствует'}

ВЛОЖЕНИЯ:
${attachmentTexts}
${extractedTexts.length ? '\nСОДЕРЖИМОЕ ВЛОЖЕНИЙ:\n' + extractedTexts.join('\n\n') : ''}
${equipResearch ? '\nСПРАВКА ПО ОБОРУДОВАНИЮ (найдено в открытых источниках):\n' + equipResearch + '\n' : ''}
ЗАГРУЗКА КОМПАНИИ:
${workloadInfo}`;

  // Вызываем AI.
  // ВАЖНО: НЕ проверяем здесь aiProvider.getConfig().has*Key — ключи грузятся
  // ЛЕНИВО из settings.ai_config при первом complete(), поэтому до первого вызова
  // getConfig() всегда отдаёт false. Из-за этой проверки разбор ВСЕГДА уходил в
  // fallback («нет ИИ разбора» на карточке РП). Пусть решает complete():
  // нет ключей → он сам вернёт demo-ответ, и мы отдадим fallback.
  try {
    // Ключи грузятся ЛЕНИВО из settings.ai_config. До первого complete() getConfig()
    // отдаёт has*Key=false, из-за чего разбор всегда падал в fallback («нет ИИ»).
    await aiProvider._loadKeysFromDB();
    const hasAnthropic = aiProvider.getConfig().hasAnthropicKey;

    // Формируем content: текст + (опционально) изображения для Vision
    let messageContent;
    if (imageBlocks.length > 0 && hasAnthropic) {
      // Мультимодальный запрос: текст + изображения (только Anthropic поддерживает Vision)
      messageContent = [
        { type: 'text', text: userMessage },
        ...imageBlocks.map((img, i) => ({
          ...img,
          // Подпись для каждого изображения
        }))
      ];
      // Добавляем инструкцию по изображениям
      messageContent[0].text += '\n\nК заявке приложены изображения (чертежи, фото, сканы). Проанализируй их содержимое и учти в оценке.';
    } else {
      messageContent = userMessage;
    }

    const response = await aiProvider.complete({
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: messageContent }],
      maxTokens: 4096,
      temperature: 0.3,
      // V416: модель по умолчанию — reasoning-модель. Без отключения reasoning она
      // весь бюджет тратит на chain-of-thought и отдаёт content="" (finish=length),
      // из-за чего карточка оставалась БЕЗ разбора ИИ. Отключаем reasoning и даём
      // запас токенов под JSON со scope_items.
      reasoning: { enabled: false }
    });

    const result = parseAIResult(response.text);

    // D-448 (FAIL верификатора, раунд 3): ИИ тоже возвращает нашу подпись как
    // реквизиты клиента. Здесь этот путь писал `contact_phone = +7 916 061-48-09`
    // и `customer_inn = 7736244785` напрямую в карточку — то есть scrub при
    // создании отменялся первым же разбором (и `applyContactFallbacks` ниже
    // добирал номер из того же тела письма). Чистим ДО записи и до fallback'ов,
    // чтобы все последующие шаги видели уже обезвреженные данные.
    try {
      const own = require('../lib/own-contacts');
      await own.loadOwnContacts(db, { log: (m) => console.warn(m) });
      const ex = result.extracted_data || (result.extracted_data = {});
      if (ex.contact_phone && own.isOwnPhone(ex.contact_phone)) {
        console.log(`[PreTender] #${preTenderId}: ИИ вернул наш телефон ${ex.contact_phone} — отброшен`);
        ex.contact_phone = null;
        ex.contact_phone2 = null;
      }
      if (ex.customer_inn && own.isOwnInn(ex.customer_inn)) {
        console.log(`[PreTender] #${preTenderId}: ИИ вернул наш ИНН ${ex.customer_inn} — отброшен`);
        ex.customer_inn = null;
      }
      if (ex.customer_name && own.isOwnName(ex.customer_name)) {
        console.log(`[PreTender] #${preTenderId}: ИИ вернул наше название «${String(ex.customer_name).slice(0, 40)}» — отброшено`);
        ex.customer_name = null;
      }
      if (ex.customer_email && own.isOwnEmail(ex.customer_email)) {
        ex.customer_email = null;
      }
    } catch (scrubErr) {
      console.warn('[PreTender] scrub AI identity failed:', scrubErr.message);
    }

    // Обновляем заявку (включая новые AI-поля)
    await db.query(`
      UPDATE pre_tender_requests SET
        ai_summary = $1,
        ai_color = $2,
        ai_recommendation = $3,
        ai_work_match_score = $4,
        ai_workload_warning = $5,
        ai_confidence = $6,
        ai_urgency = $7,
        ai_auto_suggestion = $8,
        ai_risk_factors = $9,
        ai_required_specialists = $10,
        ai_processed_at = NOW(),
        work_title = COALESCE(NULLIF($20, ''), work_title),
        ai_scope_items = COALESCE($21::jsonb, ai_scope_items),
        ai_work_type = COALESCE(NULLIF($22, ''), ai_work_type),
        work_volume = COALESCE($25, work_volume),
        work_volume_unit = COALESCE(NULLIF($26, ''), work_volume_unit),
        customer_name = COALESCE(NULLIF($11, ''), customer_name),
        customer_inn = COALESCE(NULLIF($12, ''), customer_inn),
        contact_person = COALESCE(NULLIF($13, ''), contact_person),
        contact_phone = COALESCE(NULLIF($14, ''), contact_phone),
        work_description = COALESCE(NULLIF($15, ''), work_description),
        work_location = COALESCE(NULLIF($16, ''), work_location),
        work_deadline = COALESCE($17::date, work_deadline),
        work_start_plan = COALESCE($23::date, work_start_plan),
        work_end_plan = COALESCE($24::date, work_end_plan),
        estimated_sum = COALESCE($18, estimated_sum),
        updated_at = NOW()
      WHERE id = $19
    `, [
      result.summary,
      result.color,
      result.recommendation,
      result.work_match_score,
      result.workload_warning,
      result.confidence,
      result.urgency,
      result.auto_suggestion,
      JSON.stringify(result.risk_factors),
      JSON.stringify(result.required_specialists),
      result.extracted_data?.customer_name || '',
      result.extracted_data?.customer_inn || '',
      result.extracted_data?.contact_person || '',
      result.extracted_data?.contact_phone || '',
      result.extracted_data?.work_description || '',
      result.extracted_data?.work_location || '',
      result.extracted_data?.work_deadline || null,
      result.extracted_data?.estimated_sum || null,
      preTenderId,
      result.work_title || '',
      result.scope_items && result.scope_items.length ? JSON.stringify(result.scope_items) : null,
      result.work_type || '',
      // D-292: сроки ВЫПОЛНЕНИЯ работ (раньше терялись — РП видел пустые поля).
      result.extracted_data?.work_start_plan || null,
      result.extracted_data?.work_end_plan || null,
      // Итоговый объём дублируем в work_volume/work_volume_unit — по ним
      // «Объём (итого)» заполняется сразу, без ручного ввода.
      result.volume_total != null ? result.volume_total : null,
      result.volume_unit || null
    ]);

    // V416: телефон/ИНН, если ИИ не нашёл — достаём регэкспом из текста письма
    // и справочника контрагентов. Иначе РП видел пустой телефон, хотя он есть в подписи.
    await applyContactFallbacks(preTenderId, pt, result, db);

    // КОНТАКТЫ В КАРТОЧКУ КОНТРАГЕНТА (13.11.2026). Раньше телефоны из
    // тендерной документации оставались только в pre_tender_requests и в
    // карточку клиента не попадали (33 заявки с телефоном, 0 связанных).
    try {
      await syncContactsToCustomer(db, preTenderId, result);
    } catch (e) {
      console.warn('[PreTender] sync contacts to customer failed:', e.message);
    }

    // ДОПОЛНЕНИЕ КАРТОЧКИ КОНТРАГЕНТА (23.11.2026).
    //
    // syncContactsToCustomer выше ищет карточку ТОЛЬКО по ИНН и дописывает
    // ТОЛЬКО телефоны в contacts[]. Название, почта, КПП, ОГРН и адрес
    // терялись, хотя были в письме.
    //
    // Живой пример: Гаврилова (Стройтрансгаз) позвонила 19.11 — карточка
    // #6849 получила телефон и ИНН. Прислала ТЗ 23.11 — в карточку не
    // добавилось ничего, хотя в подписи были почта, адрес и реквизиты.
    //
    // Теперь: реквизиты добираются разбором текста (extractRequisites,
    // страховка на случай, если ИИ пропустил) и дописываются в пустые
    // поля карточки. Заполненное не перетирается.
    let customerEnrich = null;
    try {
      const { enrichCustomerFromEmail } = require('./customer-enrich');
      const ptFull = await db.query(
        `SELECT pt.customer_name, pt.customer_email, pt.customer_inn, pt.contact_phone,
                pt.contact_person, pt.work_description
           FROM pre_tender_requests pt WHERE pt.id = $1`,
        [preTenderId]
      );
      const row = ptFull.rows[0];
      if (row) {
        // ВАЖНО: у pre_tender_requests НЕТ колонки body_text (проверено на
        // проде 23.11.2026) — текст письма лежит в emails.body_text.
        // Первая версия читала pt.body_text и падала с «column does not
        // exist» на каждой заявке; enrich не работал вообще.
        let bodyText = '';
        try {
          const em = await db.query(
            `SELECT e.body_text, e.body_html FROM pre_tender_requests pt
               JOIN emails e ON e.id = pt.email_id
              WHERE pt.id = $1 LIMIT 1`,
            [preTenderId]
          );
          if (em.rows[0]) {
            bodyText = String(em.rows[0].body_text || '') + '\n' + String(em.rows[0].body_html || '');
          }
        } catch (_) { /* письма может не быть — заявка из звонка */ }

        // Письмо могло прийти с НАШЕЙ подписью (сотрудник переслал письмо
        // клиента со своего адреса). Тогда телефон и почта из текста — наши,
        // и в карточку клиента их класть нельзя: живой тест 23.11.2026
        // показал, как реквизиты «НАО СВЕЗА-Мантурово» уехали в карточку
        // «Асгард-Сервис» по нашему же номеру 74993223062.
        const senderIsOurs = /@asgard-service\.com|@asgard-crm/i.test(String(row.customer_email || ''));

        customerEnrich = await enrichCustomerFromEmail(db, {
          text: bodyText + '\n' + String(row.work_description || ''),
          inn: row.customer_inn,
          kpp: result.extracted_data?.customer_kpp || null,
          ogrn: result.extracted_data?.customer_ogrn || null,
          name: row.customer_name,
          email: senderIsOurs ? null : row.customer_email,
          phone: senderIsOurs ? null : row.contact_phone,
          contactPerson: senderIsOurs ? null : row.contact_person
        });
        if (customerEnrich && customerEnrich.updated) {
          const how = customerEnrich.created ? 'создана' : 'дополнена';
          console.log(`[PreTender] #${preTenderId}: карточка контрагента #${customerEnrich.customerId} ${how}`);
        }
      }
    } catch (ceErr) {
      console.warn('[PreTender] customer enrich failed:', ceErr.message);
    }

    // Логируем
    await db.query(`
      INSERT INTO ai_analysis_log (entity_type, entity_id, analysis_type, model, provider, duration_ms, output_json)
      VALUES ('pre_tender', $1, 'pre_tender_analysis', $2, $3, $4, $5)
    `, [preTenderId, response.model, response.provider, response.durationMs, JSON.stringify(result)]);

    return result;
  } catch (err) {
    console.error('[PreTender] AI analysis error:', err.message);
    return fallbackAnalysis(pt);
  }
}

// ── Парсинг ответа AI ────────────────────────────────────────────────

function parseAIResult(text) {
  if (!text) return fallbackResult();
  let clean = text.trim();
  if (clean.startsWith('```json')) clean = clean.slice(7);
  if (clean.startsWith('```')) clean = clean.slice(3);
  if (clean.endsWith('```')) clean = clean.slice(0, -3);
  clean = clean.trim();

  try {
    const p = JSON.parse(clean);
    const color = ['green', 'yellow', 'red'].includes(p.color) ? p.color : 'yellow';
    const confidence = Math.max(0, Math.min(1, parseFloat(p.confidence) || 0.5));
    // V416: перечень объёмов — у каждой работы своя единица.
    const scopeItems = Array.isArray(p.scope_items)
      ? p.scope_items
          .filter((it) => it && (it.name || it.volume != null))
          .slice(0, 30)
          .map((it) => ({
            name: String(it.name || '').trim().slice(0, 200) || null,
            volume: Number.isFinite(Number(it.volume)) && Number(it.volume) > 0 ? Number(it.volume) : null,
            unit: it.unit ? String(it.unit).trim().slice(0, 30) : null
          }))
      : [];
    // D-292: итоговый объём тоже не должен превращаться в 0 — это выглядит как
    // «объём посчитан и равен нулю», хотя данных нет.
    const firstVol = scopeItems.find((it) => it.volume != null);
    return {
      work_title: p.work_title ? String(p.work_title).trim().slice(0, 200) : null,
      work_type: p.work_type ? String(p.work_type).trim().slice(0, 200) : null,
      scope_items: scopeItems,
      volume_total: firstVol ? firstVol.volume : null,
      volume_unit: firstVol ? firstVol.unit : null,
      summary: p.summary || '',
      color,
      recommendation: p.recommendation || '',
      work_match_score: Math.max(0, Math.min(100, parseInt(p.work_match_score) || 50)),
      workload_warning: p.workload_warning || null,
      confidence,
      urgency: ['high', 'medium', 'low'].includes(p.urgency) ? p.urgency : 'medium',
      auto_suggestion: ['accept_green', 'review', 'reject_red', 'need_info'].includes(p.auto_suggestion)
        ? p.auto_suggestion : 'review',
      risk_factors: Array.isArray(p.risk_factors) ? p.risk_factors : [],
      required_specialists: Array.isArray(p.required_specialists) ? p.required_specialists : [],
      extracted_data: p.extracted_data || {}
    };
  } catch (e) {
    console.error('[PreTender] AI JSON parse error:', e.message);
    return fallbackResult();
  }
}

function fallbackResult() {
  return {
    work_title: null,
    work_type: null,
    scope_items: [],
    summary: 'Автоматический анализ недоступен. Требуется ручная проверка.',
    color: 'yellow',
    recommendation: 'Просмотрите заявку вручную.',
    work_match_score: 50,
    workload_warning: null,
    confidence: 0,
    urgency: 'medium',
    auto_suggestion: 'review',
    risk_factors: [],
    required_specialists: [],
    extracted_data: {}
  };
}

function fallbackAnalysis(pt) {
  const text = ((pt.subject || '') + ' ' + (pt.work_description || '') + ' ' + (pt.body_text || '')).toLowerCase();
  const ourKeywords = ['промывк', 'химическ', 'трубопровод', 'монтаж', 'демонтаж', 'сварк', 'изоляц', 'нпз', 'гпз', 'нефт', 'газ', 'вентиляц'];
  const matches = ourKeywords.filter(k => text.includes(k));
  const score = Math.min(100, matches.length * 15 + 10);
  const color = score >= 70 ? 'green' : score >= 30 ? 'yellow' : 'red';

  return {
    work_title: null,
    work_type: null,
    scope_items: [],
    summary: `Обнаружено ${matches.length} ключевых слов нашего профиля: ${matches.join(', ') || 'нет'}. Требуется ручная проверка.`,
    color,
    recommendation: matches.length > 2 ? 'Рекомендуется рассмотреть заявку.' : 'Требуется детальное изучение.',
    work_match_score: score,
    workload_warning: null,
    confidence: 0.3,
    urgency: 'medium',
    auto_suggestion: 'review',
    risk_factors: [],
    required_specialists: [],
    extracted_data: {}
  };
}

/**
 * V416/D-297: дотягиваем контакты, которые ИИ не выделил.
 *  1. Телефоны — регэкспом из текста письма. Берём ДО ДВУХ: раньше
 *     сохранялся только первый, и «Телефон 2» оставался пустым, хотя номер
 *     есть (мобильный в подписи, городской в карточке клиента).
 *  2. ИНН — из справочника customers по нормализованному названию.
 * Пишем только если поле пустое: ручные правки РП не перетираем.
 */
/**
 * Синхронизация контактов из разбора документов в карточку контрагента.
 *
 * Источник — `extracted_data.contacts` (ИИ) и `contact_person/contact_phone`
 * как резерв. Пишем в `customers.contacts` (jsonb), дедуп по номеру, новый
 * номер дописываем к существующему клиенту, а не создаём второго.
 *
 * Фильтры от мусора:
 *   • номер короче 10 цифр — пропуск;
 *   • 8-800 без добавочного и без ФИО — общая линия, пропуск;
 *   • role=fax/hotline — пишем, но не делаем основным.
 */
async function syncContactsToCustomer(dbc, preTenderId, result) {
  const ex = (result && result.extracted_data) || {};
  const inn = String(ex.customer_inn || '').replace(/\D/g, '');
  if (inn.length !== 10 && inn.length !== 12) return false;

  const cust = await dbc.query('SELECT inn, contacts FROM customers WHERE inn = $1 LIMIT 1', [inn]);
  if (!cust.rows[0]) return false;

  const list = Array.isArray(ex.contacts) ? ex.contacts.slice() : [];
  // Резерв: если массива нет, но отдельные поля заполнены.
  if (!list.length && (ex.contact_phone || ex.contact_person)) {
    list.push({
      name: ex.contact_person || null,
      position: null,
      phone: ex.contact_phone || null,
      phone2: ex.contact_phone2 || null,
      ext: null,
      email: null,
      role: 'contact',
      confidence: 'medium',
    });
  }
  if (!list.length) return false;

  const contacts = Array.isArray(cust.rows[0].contacts) ? cust.rows[0].contacts.slice() : [];
  const tail = (v) => String(v || '').replace(/\D/g, '').slice(-10);
  let added = 0;

  for (const c of list) {
    const phone = String(c && c.phone || '').replace(/[^\d+]/g, '');
    const digits = phone.replace(/\D/g, '');
    const ext = String(c && c.ext || '').replace(/\D/g, '') || null;
    const role = String(c && c.role || 'contact').toLowerCase();

    if (digits.length < 10) continue;
    // 8-800 без ФИО и без добавочного — общая линия, не контакт.
    if (/^8800/.test(digits) && !ext && !(c && c.name)) continue;

    const p10 = tail(digits);
    const exists = contacts.some((x) => tail(x && x.phone) === p10 || tail(x && x.phone2) === p10);
    if (exists) continue;

    contacts.push({
      name: (c && c.name) || null,
      position: (c && c.position) || null,
      phone: digits,
      phone2: (c && c.phone2) ? String(c.phone2).replace(/\D/g, '') : null,
      ext,
      email: (c && c.email) || null,
      role: ['contact', 'fax', 'hotline', 'unknown'].includes(role) ? role : 'unknown',
      source: 'tender_doc',
      is_primary: false,
    });
    added += 1;
  }

  if (!added) return false;
  // Основной контакт: первый с role=contact и валидным номером, если primary нет.
  if (!contacts.some((x) => x.is_primary)) {
    const idx = contacts.findIndex((x) => (x.role || 'contact') === 'contact' && x.phone);
    if (idx >= 0) contacts[idx].is_primary = true;
  }

  await dbc.query(
    'UPDATE customers SET contacts = $2::jsonb, updated_at = NOW() WHERE inn = $1',
    [inn, JSON.stringify(contacts)]
  );
  console.log(`[PreTender] #${preTenderId}: +${added} контактов в карточку ${inn}`);
  return true;
}

async function applyContactFallbacks(preTenderId, pt, result, dbc = db) {
  try {
    const text = String(pt.body_text || '') + '\n' + String(pt.work_description || '');
    // Телефоны: +7 (495) 123-45-67, 8-800-555-35-35, +7 (916) 598-08-61
    const phoneRe = /(?:\+7|8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d)/g;
    const phoneMatches = text.match(phoneRe) || [];
    // Отсекаем НАШИ номера (подпись Асгарда в пересылаемом письме), иначе клиенту
    // доставался телефон менеджера, а не заказчика.
    //
    // D-448 (FAIL верификатора): прежний регэксп ловил ТОЛЬКО городские
    // (499/495/800/812) и пропускал наш мобильный +7 916 061-48-09. Хуже:
    // scrub при создании пишет NULL в contact_phone, и эта ветка при первом
    // же analyzePreTender возвращала номер из подписи обратно в БД — то есть
    // фикс сам себя отменял. Теперь используем общий список своих номеров
    // (own-contacts), а не узкий диапазон кодов.
    const ownContacts = require('../lib/own-contacts');
    const normPhone = (p) => {
      const n = String(p).replace(/[^\d+]/g, '');
      return n.startsWith('8') ? '+7' + n.slice(1) : n;
    };
    const phones = [];
    for (const m of phoneMatches) {
      const p = normPhone(m);
      if (p.replace(/\D/g, '').length < 10) continue;
      if (ownContacts.isOwnPhone(p)) continue;
      if (!phones.includes(p)) phones.push(p);
      if (phones.length >= 2) break;
    }

    const updates = [];
    const vals = [];
    let i = 1;

    const cur = await dbc.query(
      'SELECT contact_phone, customer_inn, work_title FROM pre_tender_requests WHERE id = $1',
      [preTenderId]);
    const row = cur.rows[0] || {};

    // Второй телефон хранится в карточке канбана (contact_phone2 в personal_kanban
    // нет — там meta), поэтому пишем в pre_tender только основной, а лишний
    // отдаём фронту через extracted_data, чтобы РП видел оба номера.
    if (phones.length > 1) {
      result.extracted_data = result.extracted_data || {};
      if (!result.extracted_data.contact_phone2) {
        result.extracted_data.contact_phone2 = phones[1];
      }
    }

    if (!row.contact_phone && !result.extracted_data?.contact_phone && phones.length) {
      updates.push(`contact_phone = $${i++}`);
      vals.push(phones[0].slice(0, 30));
    }

    if (!row.customer_inn && !result.extracted_data?.customer_inn && row.work_title !== undefined) {
      // D-298: пробуем несколько вариантов названия — полное и сокращение
      // («ООО «ДБК»» из письма vs «Общество с ограниченной ответственностью
      // «ДМИТРОВСКИЙ БЕЛКОВЫЙ КОМБИНАТ»» в карточке/справочнике).
      const names = [
        result.extracted_data?.customer_name,
        result.extracted_data?.customer_short_name,
        pt.customer_name,
      ].map((s) => String(s || '').trim()).filter(Boolean);
      const name = names[0] || '';
      if (name) {
        // Названия сравниваем БЕЗ кавычек и регистра: в письмах «ОАО «Волгограднефтемаш»»,
        // в справочнике — ОАО "ВОЛГОГРАДНЕФТЕМАШ". Иначе ИНН никогда не подставлялся.
        const norm = (s) => String(s || '')
          .toLowerCase()
          .replace(/[«»"'`]/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        const all = await dbc.query(
          `SELECT inn, name FROM customers
            WHERE inn IS NOT NULL AND LENGTH(inn) IN (10,12)`
        );
        const target = norm(name);
        const normAny = (s) => norm(s);
        // Ищем по ВСЕМ вариантам названия: полное, сокращение, из письма.
        const targets = names.map(normAny).filter((t) => t.length >= 4);
        // D-448 (FAIL верификатора, раунд 3): подстрочный поиск подставлял ИНН
        // чужой фирмы. «ООО «МАКС ЭКСПРЕСС»» получало ИНН ООО «МАК» (5035022276),
        // хотя своя карточка есть. На проде коллизии: МАК / МАКСИМА / МАКС ЭКСПРЕСС,
        // САМ / САММИТ СИСТЕМС, ЭКОПРОМ / ЭКОПРОМ СПБ, ВСВ / ВСВ ТЕКС.
        // Теперь: только ТОЧНОЕ совпадение названия либо совпадение по значимым
        // словам (company_names_match в SQL), а не подстрока.
        const hit = all.rows.find((r) => targets.includes(normAny(r.name)))
          || all.rows.find((r) => targets.some((t) => {
            if (t.length < 8) return false;
            const words = (s) => normAny(s).split(' ').filter((w) => w.length >= 5);
            const tw = words(t);
            const rw = words(r.name);
            if (!tw.length || !rw.length) return false;
            // Все значимые слова короткой стороны должны быть в длинной.
            const [shortSide, longSide] = tw.length <= rw.length ? [tw, rw] : [rw, tw];
            return shortSide.every((w) => longSide.some((l) => l.startsWith(w.slice(0, 8))));
          }));
        if (hit?.inn) {
          updates.push(`customer_inn = $${i++}`);
          vals.push(hit.inn);
        }
      }
    }

    if (!updates.length) return;
    updates.push('updated_at = NOW()');
    vals.push(preTenderId);
    await dbc.query(
      `UPDATE pre_tender_requests SET ${updates.join(', ')} WHERE id = $${i}`,
      vals);
  } catch (e) {
    console.warn('[PreTender] contact fallback failed:', e.message);
  }
}

/**
 * D-298: справка по оборудованию для промпта.
 * Ищем ТОЛЬКО если в тексте есть узнаваемая модель (латиница+цифры или «марка»).
 *
 * D-299: веб-поиск починен (был MALFORMED_FUNCTION_CALL из-за engine:'native'
 * вместе с system-промптом). Теперь сначала пробуем сеть — там паспортные данные
 * точнее, чем «знания» модели, и только если сеть пуста, спрашиваем модель.
 */
async function researchEquipment(pt) {
  try {
    // D-299: НЕ используем pt.subject — такой колонки у pre_tender_requests НЕТ
    // (она есть только в JOIN с emails). Из-за этого запрос падал, ошибка глушилась
    // catch'ем, и researchEquipment всегда возвращал '' — модель не находилась.
    const text = [pt.subject, pt.body_text, pt.work_description, pt.ai_work_type]
      .filter(Boolean).join(' ');

    // D-299: модель оборудования. Токены — латиница/цифры: «100HS» начинается
    // с цифры, поэтому прежняя регулярка \b[A-Z] его теряла и модель была null.
    const latinTokens = (text.match(/\b[A-Z][A-Za-z0-9-]{2,}\b|\b\d{2,}[A-Za-z][A-Za-z0-9-]*\b/g) || [])
      .filter((w) => !/^(ТКП|КП|ТЗ|ГОСТ|РФ|ИНН|КПП|ЭДО|FWD|RE|Тел|Email|Com|Www|Ru)$/i.test(w));
    // Ищем «марка + модель»: слово с заглавной, за ним 1-3 токена, среди которых
    // хотя бы один содержит цифру.
    let model = null;
    for (let i = 0; i < latinTokens.length; i++) {
      const win = latinTokens.slice(i, i + 4);
      const hasDigit = win.some((w) => /\d/.test(w));
      if (win.length >= 2 && hasDigit) {
        // берём до последнего токена с цифрой включительно
        let end = win.length - 1;
        while (end > 0 && !/\d/.test(win[end])) end--;
        if (end >= 1) {
          model = win.slice(0, end + 1).join(' ');
          break;
        }
      }
    }
    // D-299: кириллические марки (АВГ-75, КУ-101, ВВД-1,6) — до латиницы,
    // иначе «АВО АВГ-75» ловилось как латинский токен и теряло модель.
    const cyrModel = text.match(/\b(\d?[А-ЯЁ]{2,5}[-–]\d+[\d.,/-]*[А-ЯЁA-Za-z]*)\b/);
    if (cyrModel) model = cyrModel[1].trim();
    // Дополняем типом/типоразмером, если он есть в тексте рядом.
    const typeHit = text.match(/(?:тип|модель|типоразмер)\s*[:\s]*([A-ZА-Я][A-ZА-Я0-9-]{1,10})/i);
    if (model && typeHit && !model.includes(typeHit[1])) {
      model += ` ${typeHit[1]}`;
    }
    // Производительность — резко сужает поиск до нужного типоразмера.
    const perfHit = text.match(/(\d+[.,]?\d*)\s*(т\/ч|кВт|Гкал)/i);
    const perf = perfHit ? ` ${perfHit[1]} ${perfHit[2]}` : '';

    if (!model) return '';

    // 1) Сеть: паспорт/характеристики из открытых источников.
    let webFacts = '';
    try {
      const res = await aiProvider.searchWeb({
        query: `${model}${perf} паспорт площадь поверхности нагрева м2 объём воды м3`,
        maxResults: 5
      });
      const answer = String(res && res.answer ? res.answer : '').trim();
      if (answer && answer.length > 80 && !/^\[(пустой|Ошибка)/.test(answer)) {
        webFacts = answer.slice(0, 2500);
      }
    } catch (e) {
      console.warn('[PreTender] web research failed:', e.message);
    }

    // 2) Если сеть пуста — спрашиваем модель по её знаниям (страховка).
    if (!webFacts) {
      try {
        const resp = await aiProvider.complete({
          system: 'Ты инженер-теплотехник. Отвечай ТОЛЬКО фактами из паспортов оборудования. '
            + 'Если точных данных нет — напиши "точных данных нет". Не выдумывай.',
          messages: [{
            role: 'user',
            content: `Паспортные характеристики «${model}» для расчёта промывки/очистки: `
              + 'площадь поверхности нагрева м², объём воды м³, количество секций, производительность. '
              + 'Коротким списком «параметр: значение». Если модель неизвестна — так и напиши.'
          }],
          maxTokens: 600,
          temperature: 0.1,
          reasoning: { enabled: false }
        });
        const answer = String(resp && resp.text ? resp.text : '').trim();
        if (answer && !/^точных данных нет/i.test(answer)) {
          webFacts = answer.slice(0, 1500);
        }
      } catch (e) {
        console.warn('[PreTender] model research failed:', e.message);
      }
    }

    if (!webFacts) return '';
    return `Модель: ${model}\n${webFacts}`;
  } catch (e) {
    console.warn('[PreTender] equipment research skipped:', e.message);
    return '';
  }
}

// ── Информация о загрузке ────────────────────────────────────────────
async function getWorkloadInfo() {
  try {
    const [works, employees] = await Promise.all([
      db.query(`SELECT COUNT(*) as cnt FROM works WHERE work_status IN ('В работе','Мобилизация','Подготовка','На паузе','Подписание акта')`),
      db.query(`SELECT COUNT(*) as cnt FROM employees WHERE is_active = true`)
    ]);
    const activeWorks = parseInt(works.rows[0]?.cnt || 0);
    const freeWorkers = parseInt(employees.rows[0]?.cnt || 0);
    return `Активных работ: ${activeWorks}, Свободных рабочих: ${freeWorkers}`;
  } catch (e) {
    return 'Данные о загрузке недоступны';
  }
}

// Назначить pre_tender РП + создать карточку личного канбана (автоназначение из письма).
async function assignPreTenderToPm(ptId, pmUserId, movedBy, noteText) {
  const personalKanban = require('../routes/personal-kanban');
  await db.query(
    `UPDATE pre_tender_requests SET assigned_to = $1, updated_at = NOW() WHERE id = $2`,
    [pmUserId, ptId]
  );
  const info = await db.query(
    'SELECT customer_name, work_description FROM pre_tender_requests WHERE id=$1', [ptId]);
  const meta = info.rows[0] || {};
  const newSub = await personalKanban.ensureDefaultSubstages(db, pmUserId, 'pre_tender', 'new');
  const cIns = await db.query(
    `INSERT INTO personal_kanban_cards
        (owner_user_id, flow_type, entity_kind, entity_id, current_main_status, current_substage_id)
      VALUES ($1, 'pre_tender', 'pre_tender', $2, 'new', $3)
      ON CONFLICT (owner_user_id, entity_kind, entity_id)
        DO UPDATE SET is_closed=false, last_moved_at=NOW(), updated_at=NOW()
      RETURNING id, (xmax = 0) AS is_new`,
    [pmUserId, ptId, newSub]);
  const cardId = cIns.rows[0]?.id;
  const isNew = cIns.rows[0]?.is_new;
  if (cardId) {
    const finalNote = noteText
      || `${isNew ? 'Создана' : 'Переоткрыта'}: ${meta.customer_name || meta.work_description?.slice(0, 80) || `pre_tender #${ptId}`}`;
    await db.query(
      `INSERT INTO personal_kanban_card_history
          (card_id, to_main_status, moved_by, action, note)
        VALUES ($1, 'new', $2, $3, $4)`,
      [cardId, movedBy || pmUserId, isNew ? 'create' : 'reopen', finalNote]);
  }
  // inbox_application: если есть — тоже назначаем РП
  try {
    await db.query(
      `UPDATE inbox_applications ia
          SET assigned_pm_id = $1, status = 'assigned', assigned_at = NOW(), updated_at = NOW()
        FROM pre_tender_requests pt
       WHERE pt.id = $2 AND ia.email_id = pt.email_id AND ia.assigned_pm_id IS NULL`,
      [pmUserId, ptId]);
  } catch (_) {}
  return { card_id: cardId };
}

/**
 * Извлекает реквизиты организации обычным разбором текста (23.11.2026).
 *
 * ЗАЧЕМ. ИИ возвращает ИНН/КПП/ОГРН, но часто пропускает их: в подписи
 * письма они стоят отдельной строкой мелким шрифтом («ИНН 5700000164
 * КПП 770101001»), и модель их не замечает. Тогда карточка контрагента
 * остаётся без реквизитов, хотя они были в письме.
 *
 * Разбор по шаблону — не замена ИИ, а страховка: то, что модель не
 * увидела, находим регулярным выражением. Что нашлось — дописываем в
 * карточку (только пустые поля).
 *
 * ВАЖНО. Ищем ТОЛЬКО помеченные значения («ИНН 7701234567»), а не любые
 * 10 подряд цифр: голые числа в письмах — это номера закупок, суммы,
 * телефоны. Ложный ИНН хуже отсутствующего: по нему потом ищут клиента.
 */
function extractRequisites(text) {
  const out = { inn: null, kpp: null, ogrn: null, phone: null, address: null, city: null, contacts: [] };
  const raw = String(text || '');
  if (!raw) return out;

  const plain = raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[a-z/!][^>]*>/gi, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#160;/g, ' ');

  // Строки нужны и для адреса, и для подписи — считаем один раз.
  const lines = plain.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);

  // ── ИНН ─────────────────────────────────────────────────────────────
  // 10 цифр (юрлицо) или 12 (ИП). Метка «ИНН» обязательна, регистр любой.
  // Между меткой и числом допускаем двоеточие, пробелы, №.
  const innM = plain.match(/ИНН\s*[:№]?\s*(\d{10}|\d{12})(?!\d)/i);
  if (innM) out.inn = innM[1];

  // ── КПП ─────────────────────────────────────────────────────────────
  // 9 цифр. Метка обязательна: без неё 9 цифр встречаются в номерах
  // закупок и извещений.
  const kppM = plain.match(/КПП\s*[:№]?\s*(\d{9})(?!\d)/i);
  if (kppM) out.kpp = kppM[1];

  // ── ОГРН ────────────────────────────────────────────────────────────
  // 13 цифр (юрлицо) или 15 (ИП). Метка обязательна.
  const ogrnM = plain.match(/ОГРН\s*(?:ИП)?\s*[:№]?\s*(\d{13}|\d{15})(?!\d)/i);
  if (ogrnM) out.ogrn = ogrnM[1];

  // ── Телефон (общий) ─────────────────────────────────────────────────
  // Берём первый номер с кодом города — это обычно коммутатор компании,
  // а не личный мобильный подписанта.
  const cityPhone = plain.match(/(?:\+7|8)[\s(-]*([348]\d{2})[\s)-]*(\d{3})[\s-]*(\d{2})[\s-]*(\d{2})(?!\d)/);
  if (cityPhone) {
    out.phone = '7' + cityPhone[1] + cityPhone[2] + cityPhone[3] + cityPhone[4];
  }

  // ── Адрес ───────────────────────────────────────────────────────────
  // «123112, г. Москва, ул. Тестовская, д. 10» — индекс, город, улица, дом.
  // Разбираем по строкам, а не одним regex: в письмах адрес всегда на
  // отдельной строке, а общий шаблон по всему тексту ловил обрывки фраз
  // и путался на переносах.
  const addrLine = lines.find((l) => {
    if (l.length > 200) return false;
    const hasStreet = /(ул\.|улица|пр-т|проспект|пер\.|переулок|ш\.|шоссе|наб\.|набережная|проезд|бульвар)/i.test(l);
    const hasHouse = /(д\.|дом|стр\.|строение|корп\.|корпус)\s*\d+/i.test(l);
    return hasStreet && hasHouse;
  });
  if (addrLine) {
    out.address = addrLine.replace(/\s+/g, ' ').trim().slice(0, 400);
  }

  // Город ищем отдельно от адреса: в письмах он часто на своей строке
  // («123112, г. Москва,»), а улица с домом — на следующей. Привязка
  // города к строке адреса давала null, хотя город в письме есть.
  for (const l of lines) {
    if (l.length > 160) continue;
    const cityM = l.match(/(?:^|,)\s*(?:г\.|город)\s*([А-ЯЁ][а-яё-]+(?:[\s-][А-ЯЁ][а-яё-]+)?)/);
    if (cityM && cityM[1] && !/^(улица|город)$/i.test(cityM[1])) {
      out.city = cityM[1].trim();
      break;
    }
  }

  // ── Контакты из подписи ─────────────────────────────────────────────
  // ФИО + должность + телефон + почта. Разбираем блок подписи: последние
  // 25 непустых строк. Этого хватает для «С уважением, Гаврилова Ирина
  // Константиновна, руководитель отдела, тел. +7 937 142-05-52».
  const tail = lines.slice(-25);
  const fioRe = /^([А-ЯЁ][а-яё]+)\s+([А-ЯЁ][а-яё]+)\s+([А-ЯЁ][а-яё]+)$/;
  const emailRe = /[\w.+-]+@[\w-]+\.[\w.-]+/;
  const personPhoneRe = /(?:\+7|8)[\s(-]*9(\d{2})[\s)-]*(\d{3})[\s-]*(\d{2})[\s-]*(\d{2})(?!\d)/;

  for (const l of tail) {
    const fio = l.match(fioRe);
    if (!fio) continue;
    const name = fio[0];
    // Телефон и почта могут быть в соседних строках подписи.
    const idx = tail.indexOf(l);
    const around = tail.slice(Math.max(0, idx - 1), idx + 3).join(' ');
    const ph = around.match(personPhoneRe);
    const em = around.match(emailRe);
    if (!ph && !em) continue;
    out.contacts.push({
      name,
      position: null,
      phone: ph ? '79' + ph[1] + ph[2] + ph[3] + ph[4] : null,
      email: em ? em[0] : null,
      role: 'contact'
    });
  }

  return out;
}

module.exports = {
  createPreTenderFromEmail,
  assignPreTenderToPm,
  analyzePreTender,
  getWorkloadInfo,
  SYSTEM_PROMPT,
  // Разбор подписи и реквизитов — используется сервисом дополнения карточки
  // контрагента (customer-enrich.js) и тестами.
  extractSignatureData,
  extractRequisites,
  // Диагностика: что реально попадает в промпт из вложений (D-292).
  __extractTextForDebug: extractTextFromFile,
  __extractTextFromZip: extractTextFromZip
};

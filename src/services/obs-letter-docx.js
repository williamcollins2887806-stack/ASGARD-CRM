'use strict';

/**
 * src/services/obs-letter-docx.js
 *
 * D-384: письмо для ОБС в РЕДАКТИРУЕМОМ Word на фирменном бланке.
 *
 * ЗАЧЕМ. Первая версия «Word» собирала DOCX из текста PDF: получался
 * голый текст без логотипа, без реквизитов и без подписи. Заказчик
 * 27.10.2026: «Так не пойдёт. Нужен нормальный ворд. Как шаблон Димы 1в1
 * на оф бланке с логотипом». Для PDF такой бланк уже был (obs-letter.js),
 * а для Word — нет.
 *
 * РЕШЕНИЕ. Не изобретаем второй бланк: используем ТОТ ЖЕ официальный шаблон,
 * что и вся исходящая переписка — `templates/customer-letter-tpl.docx`
 * (в нём логотип АСГАРД, реквизиты, банк, поля под подпись и печать).
 * Рендер — через `docxtemplater` (уже в зависимостях), тот же путь, что у
 * `letter/docx-letter.js`. Значит Word-письмо ОБС и остальная переписка
 * выглядят одинаково и правятся в одном месте.
 *
 * ЧТО ПОДСТАВЛЯЕМ:
 *   • номер и дата исходящего — из генератора (obs-letter.js);
 *   • заголовок документа — «Письмо для оплаты через ОБС»;
 *   • адресат — получатель ОБС (по умолчанию администрация объекта);
 *   • тело — тот же текст, что в PDF: основание, перечень, сумма, лимит;
 *   • подпись гендиректора + печать (картинки из public/assets/img).
 *
 * ПОЧЕМУ ТЕЛО ОДНО НА ДВА ФОРМАТА. Текст письма обязан совпадать в PDF и
 * Word — иначе бухгалтерия распечатает одно, а отправит другое. Поэтому
 * `buildLetterBody()` живёт в obs-letter.js и используется обоими
 * генераторами.
 */

const fs = require('fs');
const path = require('path');

const _shared = require('./letter/_shared');

let _Docxtemplater = null;
let _PizZip = null;
let _ImageModule = null;

function _loadLibs() {
  if (_Docxtemplater && _PizZip && _ImageModule) {
    return { Docxtemplater: _Docxtemplater, PizZip: _PizZip, ImageModule: _ImageModule };
  }
  _Docxtemplater = require('docxtemplater');
  _PizZip = require('pizzip');
  _ImageModule = require('docxtemplater-image-module-free');
  return { Docxtemplater: _Docxtemplater, PizZip: _PizZip, ImageModule: _ImageModule };
}

// D-384: шаблон письма ОБС — производный от официального бланка
// (customer-letter-tpl.docx), из которого убраны тендерные строки
// «Реестровый номер процедуры» и «Лот № …». Собирается скриптом
// tools/make_obs_docx_template.js. Логотип, реквизиты, подпись и печать —
// те же, что у всей исходящей переписки.
const TPL_DEFAULT = path.join(__dirname, '..', '..', 'templates', 'obs-letter-tpl.docx');
// Фолбэк на официальный бланк. НО: customer-letter-tpl содержит тендерные
// строки «Реестровый номер процедуры» и «Лот № …», которые в письме банку
// бессмысленны (замечание Д. Путкова 18.11.2026). Поэтому при откате на него
// эти поля принудительно обнуляются — см. payload ниже.
const TPL_FALLBACK = path.join(__dirname, '..', '..', 'templates', 'customer-letter-tpl.docx');

/** Экранирование для docxtemplater: `{` и `}` в тексте ломают шаблон. */
function safeText(s) {
  return String(s == null ? '' : s).replace(/\{/g, '(').replace(/\}/g, ')');
}

/**
 * Картинки подписи и печати для image-module.
 * Размеры подобраны под поле подписи шаблона (как в letter/docx-letter.js).
 */
/**
 * Ступени «уместить на 1 лист» (только ОБС).
 * 0 — обычный вид + ужатое нижнее поле;
 * 1 — чуть меньше шрифт/интервалы тела;
 * 2 — ещё плотнее + печать 4 см вместо 5.
 *
 * Жалоба Д. Путкова 23.11.2026: часто на вторую страницу уезжают только
 * печать и подпись. Нижнее поле шаблона было 1583 твипа (~28 мм) — воздух
 * съедал лист. Режем поле и при необходимости уплотняем тело.
 */
const COMPACT_STAMP_CM = [5.0, 5.0, 4.0];

function _buildImageOpts(withSignature, withStamp, compactStep) {
  const { ImageModule } = _loadLibs();
  const base = process.cwd();
  const step = Math.max(0, Math.min(2, Number(compactStep) || 0));
  const stampCm = COMPACT_STAMP_CM[step];
  const pick = (name) => {
    try { return fs.readFileSync(path.join(base, 'public', 'assets', 'img', name)); }
    catch (_) { return Buffer.alloc(0); }
  };
  // Комбинированный факсимиле (печать + подпись одним PNG с прозрачным фоном).
  // Если файла нет — старый раздельный путь (stamp.png / signature.png).
  const combined = (() => {
    try {
      const p = path.join(base, 'public', 'assets', 'img', 'obs_stamp_sign.png');
      if (fs.existsSync(p)) return fs.readFileSync(p);
    } catch (_) { /* */ }
    return null;
  })();

  return {
    centered: false,
    getImage(tagValue, tagName) {
      // Один слой: комбинированная печать+подпись в {%stamp_img}.
      // {%signature_img} пустой — иначе двойное наложение.
      if (tagName === 'stamp_img') {
        if (!withStamp && !withSignature) return Buffer.alloc(0);
        if (combined) return combined;
        return withStamp ? pick('stamp.png') : Buffer.alloc(0);
      }
      if (tagName === 'signature_img') {
        if (combined) return Buffer.alloc(0);
        return withSignature ? pick('signature.png') : Buffer.alloc(0);
      }
      // Логотип бланка — из шаблона (word/media), не asgard_logo CRM.
      if (tagName === 'logo_img') return Buffer.alloc(0);
      return Buffer.alloc(0);
    },
    getSize(tagValue, tagName) {
      if (tagName === 'stamp_img') {
        // Д. Путков 12.11.2026: базово 5 см. На ступени compact=2 — 4 см,
        // чтобы печать+подпись не уезжали на второй лист.
        const pt = stampCm / 2.54 * 72;
        return combined ? [Math.round(pt * 1.42), Math.round(pt)] : [Math.round(pt), Math.round(pt)];
      }
      if (tagName === 'signature_img') return [113, 42];
      return [0, 0];
    },
  };
}

/**
 * Пост-обработка XML: поля + уплотнение тела под один лист А4.
 * Трогает только готовый document.xml письма ОБС (customer-letter не зовёт).
 *
 * @param {string} xml
 * @param {number} compactStep 0..2
 * @returns {string}
 */
function applyObsOnePageFit(xml, compactStep) {
  const step = Math.max(0, Math.min(2, Number(compactStep) || 0));
  // 850 / 700 / 567 твипов ≈ 15 / 12 / 10 мм. Было 1583 (~28 мм).
  const bottom = [850, 700, 567][step];
  const top = [851, 700, 567][step];

  let out = xml.replace(
    /<w:pgMar[^/]*\/>/,
    `<w:pgMar w:top="${top}" w:right="850" w:bottom="${bottom}" w:left="993" w:header="0" w:footer="0" w:gutter="0"/>`
  );
  out = out.replace(/<w:docGrid[^/]*\/>/g, '<w:docGrid w:linePitch="240"/>');

  // Кап больших before/after (приветствие раньше before=360 after=480).
  const maxBefore = [200, 120, 60][step];
  const maxAfter = [200, 120, 80][step];
  out = out.replace(/w:before="(\d+)"/g, (_, n) => {
    const v = Number(n);
    return `w:before="${v > maxBefore ? maxBefore : v}"`;
  });
  out = out.replace(/w:after="(\d+)"/g, (_, n) => {
    const v = Number(n);
    if (v === 0) return 'w:after="0"';
    return `w:after="${v > maxAfter ? maxAfter : v}"`;
  });

  // Тело письма в шаблоне — 24 half-pt (12 pt). На ступени 1/2 ужимаем.
  // Шапка Franklin Gothic (16/22) и заголовок (28) не трогаем.
  if (step >= 1) {
    const bodySz = [24, 22, 20][step];
    out = out.replace(/w:sz w:val="24"/g, `w:sz w:val="${bodySz}"`);
    out = out.replace(/w:szCs w:val="24"/g, `w:szCs w:val="${bodySz}"`);
  }
  return out;
}

/**
 * Сформировать DOCX письма для ОБС на официальном бланке.
 *
 * @param {object} db — pg pool/клиент
 * @param {number} docId — id строки doc_registry (счёт)
 * @param {object} [opts]
 * @param {string} [opts.number]   — номер исходящего (если уже выдан)
 * @param {string} [opts.dateText] — дата письма строкой
 * @param {boolean} [opts.with_signature=true]
 * @param {boolean} [opts.with_stamp=true]
 * @param {string} [opts.template_path]
 * @returns {Promise<Buffer>}
 */
async function generateObsLetterDocx(db, docId, opts = {}) {
  // Данные и текст берём из того же модуля, что и PDF — один источник правды.
  const obs = require('./obs-letter');
  // V473: если пришёл payload из модалки (номер/дата/сумма/перечень), собираем
  // данные по нему. Иначе — как раньше, из строки реестра.
  const data = opts.payload
    ? await obs.buildLetterDataFromPayload(db, docId, opts.payload)
    : await obs.loadLetterData(db, docId);
  const { doc, company, gendir, subcontract } = data;

  // Номер и дату: если письмо уже сформировано в PDF — используем тот же
  // номер, чтобы Word и PDF не разъезжались.
  let number = opts.number || null;
  const dateText = opts.dateText
    || (opts.payload && opts.payload.letter_date
      ? _shared.formatRuDate(opts.payload.letter_date)
      : _shared.formatRuDate(new Date()));
  if (!number) {
    try {
      const cur = await db.query(
        `SELECT l.invoice_number FROM doc_registry d
           JOIN doc_registry l ON l.id = d.obs_letter_doc_id
          WHERE d.id = $1`, [docId]);
      const inv = cur.rows[0] && cur.rows[0].invoice_number;
      if (inv) number = String(inv).replace(/^Исх\.\s*/i, '');
    } catch (_) { /* нет письма — выдадим новый номер */ }
  }
  // V473: предпросмотр НЕ расходует исходящий номер. Раньше здесь стояла
  // безусловная выдача — и каждое нажатие «Предпросмотр» съедало номер из
  // счётчика, хотя письмо могло так и не понадобиться.
  if (!number && !opts.payload) number = await obs.nextOutgoingNumber(db, new Date());

  // D-392: текст письма раскладывается по СМЫСЛОВЫМ блокам, как в эталонном
  // письме заказчика. Раньше всё уходило одним массивом body_paragraphs, и
  // шаблон печатал сплошной комок. Теперь у каждого блока свой цикл в шаблоне,
  // со своим форматированием: обоснование, перечень, счёт, обоснование
  // необходимости, просьба об оплате.
  const blocks = obs.buildLetterBlocks(data, { number, dateText });

  const { Docxtemplater, PizZip, ImageModule } = _loadLibs();
  // Если спец-шаблон ещё не собран — падаем на официальный бланк, чтобы
  // Word формировался всегда (пусть и с лишними тендерными строками).
  const templatePath = opts.template_path
    || (fs.existsSync(TPL_DEFAULT) ? TPL_DEFAULT : TPL_FALLBACK);
  if (!fs.existsSync(templatePath)) {
    throw new Error(`Шаблон бланка не найден: ${templatePath}`);
  }

  const gross = Number(doc.amount_gross || 0);
  const vat = Number(doc.vat_amount || 0);
  const ratePct = Number(doc.vat_rate || 0) > 1
    ? Number(doc.vat_rate)
    : Number(doc.vat_rate || 0) * 100;

  const asParas = (arr) => (Array.isArray(arr) ? arr : []).map((t) => ({ text: safeText(t) }));

  const payload = {
    letter_number: safeText(number),
    // ═══ РАЗДЕЛЕНИЕ ШАБЛОНОВ (18.11.2026) ═══════════════════════════════
    //
    // Заказчик: «ты переделал шаблон под общение с заказчиком. Нужно разделить
    // шаблоны. ОБС — это не заказчик, а банк».
    //
    // Письмо ОБС уходит В БАНК. В нём не должно быть ничего от тендерной
    // переписки с заказчиком:
    //   • «Реестровый номер процедуры» — это внутренняя нумерация закупки;
    //   • «Лот № «…»» — привязка к лоту закупки;
    //   • тендерная подшапка.
    // В `obs-letter-tpl.docx` этих полей физически нет. Но если он не найден и
    // мы падаем на `customer-letter-tpl.docx`, шаблон печатает их заголовками,
    // а значения приходят пустыми — получается «Реестровый номер процедуры:» и
    // «Лот № «»» без данных (скриншот Д. Путкова 18.11.2026).
    //
    // Поэтому здесь эти ключи заданы явно и ПУСТЫМИ, независимо от шаблона:
    // даже при фолбэке строки не напечатаются, потому что шаблон проверяет
    // непустоту. А для переписки с заказчиком (`letter/docx-letter.js`) те же
    // поля заполняются из `correspondence` — там они нужны и работают.
    //
    // ВАЖНО: ключи объявлены ОДИН раз. Раньше этот блок шёл дважды подряд,
    // и второй молча перекрывал первый (no-dupe-keys) — правка первого
    // ничего не меняла в выводе.
    header_subline: '',
    procedure_number: '',
    lot_number: '',
    lot_title: '',
    hide_procurement_block: '1',
    // D-392h: дата не должна разрываться между строкой и «г.». В шаблоне
    // это один прогон, но при узком месте Word переносит «г.» отдельно.
    // Ставим неразрывные пробелы внутри даты.
    letter_date_short: safeText(String(dateText).replace(/ /g, '\u00A0')),
    company_org_short: safeText(company.name_short),

    // D-384: шаблон печатает «Реестровый номер процедуры: …» и «Лот № …»,
    // если передать хоть что-то. Для письма ОБС эти строки не нужны —
    // оставляем пустыми (ключи объявлены выше, один раз) и подавляем блок.
    // Флаг для шаблона: если он умеет скрывать лот-блок по пустому значению —
    // этот ключ гарантирует, что «Лот № «».» не появится.

    // ── Заголовок письма ─────────────────────────────────────────────────
    //
    // ЗАМЕЧАНИЕ Д. ПУТКОВА 18.11.2026: «Письмо для оплаты через ОБС по счёту
    // № УТ-2633 от 2026-11-12 — вот такое писать не нужно».
    //
    // Причина: заголовок дублировал то, что уже сказано в теле («в адрес
    // ООО «Асгард-Сервис» выставлен счёт на оплату № УТ-2633 от 12.11.2026»).
    // В официальном письме заголовок должен быть один и короткий, а реквизиты
    // счёта — в тексте. Убираем подзаголовок с номером счёта полностью.
    letter_kind_title: 'Письмо для оплаты через ОБС',
    letter_kind_sub: '',

    customer_full_name: '',           // получатель ОБС — обезличенно, письмо в банк
    recipient_name_short: 'Уважаемые коллеги!',
    recipient_note: [],
    // Обращение. ЗАМЕЧАНИЕ 18.11.2026: «Уважаемые Коллеги!» с заглавной «К»
    // посередине строки — типографская ошибка. Пишем строчными.
    recipient_greeting: 'Уважаемые коллеги!',

    body_html: '',
    body_paragraphs: asParas(blocks.all),

    // D-392: блоки эталонного письма — каждый со своим форматированием.
    intro_paragraphs: asParas(blocks.intro),
    items: asParas(blocks.items),
    invoice_paragraphs: asParas(blocks.invoice),
    outro_paragraphs: asParas(blocks.outro),
    // D-397 (FAIL верификатора 07.11.2026): строка «Оплату просим провести с
    // ОБС …» идёт после «Просим оплатить» и раньше никуда не попадала — Word
    // выходил без реквизита оплаты. Приклеиваем её к блоку просьбы: в образце
    // это продолжение той же мысли, отдельный абзац в шаблоне не нужен.
    request_paragraphs: asParas((blocks.request || []).concat(blocks.post || [])),

    procurement_intro: [],
    procurement_lot: [],
    project_intro: '',
    project_outro: [],
    questions: [],

    gendir_name: safeText(gendir.name),
    gendir_position: safeText(gendir.position),
    // D-385 (Д. Путков, 28.10.2026: «убрать исполнителя письма или переделать
    // на кого-то, например на инициатора»). Раньше при отсутствии имени
    // подставлялось название компании — получалось «Исп.: ООО «Асгард-Сервис»»,
    // строка без смысла. Теперь исполнитель — тот, кто завёл счёт.
    executor_name: safeText((data.initiator && data.initiator.name) || ''),
    executor_phone_email: safeText(
      [
        (data.initiator && data.initiator.phone) || '',
        (data.initiator && data.initiator.email) || '',
      ].filter(Boolean).join(' · ')
    ),

    bank_name: company.bank_name,
    bank_account: company.bank_rs,
    bank_corr_account: company.bank_ks,
    bank_bik: company.bank_bik,
    company_inn: company.inn,
    company_kpp: company.kpp,
    company_inn_kpp: `${company.inn} / ${company.kpp}`,
    company_bank_name: company.bank_name || '',
    company_bank_account: company.bank_rs || '',
    company_bank_corr_account: company.bank_ks || '',
    company_bank_bic: company.bank_bik || '',
    company_ogrn: company.ogrn || '',
    company_address: company.legal_address,
    company_phone: company.phone,
    company_email: company.email,

    // Суммы дублируем в шаблон — часть шаблонов умеет печатать их отдельно.
    invoice_number: safeText(doc.invoice_number || ''),
    amount_gross: gross.toFixed(2),
    vat_amount: vat.toFixed(2),
    vat_rate: String(Math.round(ratePct)),

    signature_img: 'signature.png',
    stamp_img: 'stamp.png',
    logo_img: 'asgard_logo.png',
  };

  // V488: убираем из отрендеренного XML пустые рисунки от неиспользованных
  // тегов изображений (`{%signature_img}` при комбинированной печати).
  //
  // ImageModule на пустой буфер всё равно вставляет `<w:drawing>` с
  // extent 22×22 мм — в письме появлялась пустая рамка рядом с факсимиле,
  // а Word ругался на отсутствующий media. Вырезаем такие рисунки ДО
  // пост-обработки печати, чтобы она нашла именно печать.

  const compactStep = Math.max(0, Math.min(2, Number(opts.compact) || 0));
  const stampCm = COMPACT_STAMP_CM[compactStep];

  const zip = new PizZip(fs.readFileSync(templatePath, 'binary'));
  const imageModule = new ImageModule(_buildImageOpts(
    opts.with_signature !== false,
    opts.with_stamp !== false,
    compactStep
  ));

  const docx = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    modules: [imageModule],
    nullGetter: () => '',
  });
  docx.render(payload);

  const outZip = docx.getZip();

  // V493: реквизиты шапки — правее логотипа.
  //
  // Дефект 14.11.2026 (Д. Путков, скриншот предпросмотра): «шапка справа —
  // текст наезжает под логотип». Логотип в шаблоне — плавающий anchor шириной
  // ≈7.4 см, а абзацы реквизитов выровнены по правому краю на всю ширину
  // страницы, поэтому первые строки уходили под картинку.
  //
  // Лечим без пересборки шаблона: абзацам шапки (до таблицы «Исх. №») даём
  // левый отступ 7.6 см. Ищем строго по маркерам реквизитов, чтобы не задеть
  // тело письма и блок подписи.
  {
    let xml = outZip.file('word/document.xml').asText();
    // Здесь шаблон УЖЕ отрендерен: плейсхолдеров `{company_*}` больше нет,
    // поэтому опознаём строки шапки по содержимому — юрлицо, адрес, ИНН,
    // банк, счета, БИК, контакты.
    const HEAD_TEXT = /(^|\s)(ООО|ПАО|АО|ИП)\s|ИНН\s*\/\s*КПП|^р\/с\s|^к\/с\s|^БИК\s|e-mail:|^\d{6},\s/;
    const tblAt = xml.indexOf('Исх. №');
    const headLimit = tblAt > 0 ? xml.lastIndexOf('<w:tbl>', tblAt) : xml.length;
    let indentFixed = 0;
    let out = '';
    let cursor = 0;
    for (const m of xml.matchAll(/<w:p\b[^>]*>(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/g)) {
      if (m.index == null) continue;
      out += xml.slice(cursor, m.index);
      cursor = m.index + m[0].length;
      const p = m[0];
      const text = p.replace(/<[^>]+>/g, '').trim();
      const isHeader = m.index < headLimit
        && text.length > 0
        && HEAD_TEXT.test(text)
        && !/w:drawing/.test(p)
        && !/<w:ind\b/.test(p);
      if (!isHeader) { out += p; continue; }
      indentFixed += 1;
      out += /<w:pPr>/.test(p)
        ? p.replace(/<w:pPr>/, '<w:pPr><w:ind w:left="4320"/>')
        : p.replace(/^(<w:p\b[^>]*>)/, '$1<w:pPr><w:ind w:left="4320"/></w:pPr>');
    }
    out += xml.slice(cursor);
    if (indentFixed) {
      outZip.file('word/document.xml', out);
      console.log(`[obs-letter-docx] шапка: отступ от логотипа у ${indentFixed} абз.`);
    }
  }

  // V493: тело письма — по ширине, как в эталоне письма.
  //
  // Шаблон выравнивает абзацы `w:jc="both"` — это и есть нужное выравнивание
  // по ширине. V493 ошибочно переводил их в `left` (боролся с растяжением
  // коротких строк), но настоящая причина была в другом: одиночный Enter
  // оставался внутри абзаца. Теперь каждый Enter — отдельный абзац (см.
  // `letterParagraphsFromTextarea`), поэтому `both` работает правильно:
  // длинные абзацы выравниваются по ширине, ручной перенос даёт новую строку.
  // Разметку не трогаем — оставляем `both` как в шаблоне.

  // D-385: если исполнителя нет (счёт завёл служебный аккаунт), шаблон
  // оставил бы висячее «Исп.:» — в исходящем документе это брак. Убираем
  // весь абзац целиком, как когда-то тендерные строки в шаблоне.
  const hasExecutor = !!(payload.executor_name || payload.executor_phone_email);
  if (!hasExecutor) {
    const xml = outZip.file('word/document.xml').asText();
    const re = /<w:p\b[^>]*>(?:(?!<\/w:p>)[\s\S])*?Исп\.:(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/g;
    const cleaned = xml.replace(re, '');
    if (cleaned !== xml) outZip.file('word/document.xml', cleaned);
  }

  // V488: вырезать остаточные рисунки от неиспользованных тегов изображений.
  //
  // `signature_img` отдаёт пустой буфер (подпись уже внутри комбинированного
  // `obs_stamp_sign.png`), но ImageModule всё равно вставляет `<w:drawing>`
  // с extent 22×22 мм и ссылкой на несуществующий media. В готовом письме это
  // пустая рамка рядом с печатью + «две печати» на глаз.
  {
    const xml = outZip.file('word/document.xml').asText();
    const relsFile = outZip.file('word/_rels/document.xml.rels');
    let rels = relsFile ? relsFile.asText() : '';

    // Какие rel ведут на отсутствующие/пустые файлы media.
    const badRid = new Set();
    const badMedia = new Set();
    for (const m of rels.matchAll(/<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="media\/([^"]+)"/g)) {
      const path = 'word/media/' + m[2];
      const f = outZip.file(path);
      if (!f || f.dir || f.asUint8Array().length === 0) {
        badRid.add(m[1]);
        badMedia.add(m[2]);
      }
    }
    if (badRid.size) {
      let out = xml;
      for (const rid of badRid) {
        // Удаляем ТОЛЬКО сам рисунок, а не абзац вокруг него.
        //
        // V490: прежний код вырезал абзац целиком регуляркой
        // `<w:p\b[^>]*>...r:embed="rIdN"...</w:p>`. Она цепляла и
        // самозакрытые `<w:p/>`, поэтому граница абзаца уезжала: открывающий
        // `<w:p>` одного абзаца съедался вместе с закрывающим `</w:p>`
        // соседнего. Результат в готовом файле — `w:p` открыт 15, закрыт 14,
        // и Word писал «Файл поврежден» (проверено Word 16.0 через COM).
        //
        // Пустой абзац от неиспользованного {%signature_img} не мешает: он
        // без текста и без рисунка, высоты почти не даёт.
        out = out.replace(
          new RegExp(`<w:drawing>(?:(?!</w:drawing>)[\\s\\S])*?r:embed="${rid}"[\\s\\S]*?</w:drawing>`, 'g'), '');
        rels = rels.replace(new RegExp(`<Relationship\\b[^>]*Id="${rid}"[^>]*/>`, 'g'), '');
      }
      outZip.file('word/document.xml', out);
      if (relsFile) outZip.file('word/_rels/document.xml.rels', rels);
    }
    for (const name of badMedia) outZip.remove('word/media/' + name);
  }

  // D-392d: РАЗМЕРЫ ФАКСИМИЛЕ. ImageModule получает размеры в пикселях и
  // пересчитывает их по-своему; на практике печать и подпись вставали
  // как 0×0 (проверено по готовому XML), то есть занимали абзацы, но были
  // невидимы, а письмо всё равно уезжало на второй лист.
  //
  // Теперь размеры задаются напрямую в XML: находим картинки по r:embed
  // (печать — первая по порядку, подпись — вторая) и проставляем extent.
  // 1 см = 360000 EMU.
  {
    const xml = outZip.file('word/document.xml').asText();
    const CM = 360000;
    // D-392f: ПОРЯДОК И РАЗМЕР. В шаблоне печать стоит ПЕРЕД подписью и
    // уезжала на второй лист одна (проверено pdfimages: стр.2 — только
    // печать). Делаем её соразмерной (2.2 см) — тогда помещается вместе с
    // подписью на первой.
    const sizes = [
      { w: Math.round(2.2 * CM), h: Math.round(2.2 * CM) },   // печать
      { w: Math.round(3.6 * CM), h: Math.round(1.35 * CM) },  // подпись
    ];
    let i = 0;
    const patched = xml.replace(/(<wp:extent cx=")(\d+)(" cy=")(\d+)("[^/]*\/>)/g, (m, a, cx, b, cy, d) => {
      // Логотип крупный — его не трогаем (в шаблоне уже 5.5 см).
      if (Number(cx) > 1500000) return m;
      const s = sizes[Math.min(i++, sizes.length - 1)];
      return `${a}${s.w}${b}${s.h}${d}`;
    });
    if (patched !== xml) outZip.file('word/document.xml', patched);
  }

  // D-392f: убираем ЛИШНИЕ ПУСТЫЕ АБЗАЦЫ В КОНЦЕ документа. Word добавляет
  // невидимый абзац после последнего элемента, и он уезжает на новую
  // страницу, если места впритык. Оставляем ровно один перед sectPr.
  //
  // V490 — КРИТИЧЕСКИЙ ДЕФЕКТ (Word: «Файл поврежден»). Прежний код собирал
  // ВСЕ `<w:p>` регуляркой по всему document.xml, включая абзацы ВНУТРИ
  // таблиц. Дальше он брал `tail` — всё, что после последнего «содержательного»
  // абзаца, — и удалял из документа. А «последним содержательным» оказывался
  // абзац с подписью директора, ПОСЛЕ которого в разметке ещё лежат ячейки
  // шапки-таблицы. В результате из `<w:tc>` вырезался единственный `<w:p>`,
  // и ячейка оставалась без блочного элемента. По схеме OOXML (CT_Tc) это
  // недопустимо: LibreOffice терпит и делает PDF, Word отказывается открывать.
  //
  // Бисекция подтвердила: правка ровно этого блока переводит файл из
  // «не открывается» в «открывается». Теперь чистим ТОЛЬКО хвост тела
  // документа, и только абзацы, стоящие ВНЕ таблиц.
  {
    const xml = outZip.file('word/document.xml').asText();

    // Границы w:body.
    const bodyOpen = xml.indexOf('<w:body>');
    const bodyClose = xml.lastIndexOf('</w:body>');
    if (bodyOpen >= 0 && bodyClose > bodyOpen) {
      const head = xml.slice(0, bodyOpen + '<w:body>'.length);
      const body = xml.slice(bodyOpen + '<w:body>'.length, bodyClose);
      const tailXml = xml.slice(bodyClose);

      // Размечаем, какие позиции в body принадлежат таблицам — их не трогаем.
      const inTable = new Array(body.length).fill(false);
      for (const m of body.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>/g)) {
        for (let i = m.index; i < m.index + m[0].length; i += 1) inTable[i] = true;
      }

      // Абзацы верхнего уровня (вне таблиц), идущие до sectPr.
      const sectAt = body.indexOf('<w:sectPr');
      const scope = sectAt >= 0 ? body.slice(0, sectAt) : body;
      const paras = [...scope.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)]
        .filter((m) => !inTable[m.index]);

      // С конца: сколько подряд пустых абзацев (без текста и без картинок).
      let emptyTail = 0;
      for (let i = paras.length - 1; i >= 0; i -= 1) {
        const p = paras[i][0];
        const hasText = p.replace(/<[^>]+>/g, '').trim().length > 0;
        const hasPic = /w:drawing/.test(p);
        if (hasText || hasPic) break;
        emptyTail += 1;
      }
      // Оставляем один пустой абзац (Word требует абзац перед sectPr).
      if (emptyTail > 1) {
        let outBody = body;
        for (const m of paras.slice(paras.length - emptyTail + 1)) {
          outBody = outBody.replace(m[0], '');
        }
        outZip.file('word/document.xml', head + outBody + tailXml);
      }
    }
  }

  // Факсимиле (печать+подпись) — ВЕРХНИЙ слой на абзаце должности/ФИО.
  // Абзац {%stamp_img} убираем целиком: иначе LibreOffice резервирует под
  // него высоту и печать уезжает на 2-ю страницу (проверено pdfimages 09.11).
  //
  // V488 (дефект 11.11.2026): раньше факсимиле искалось как «последний
  // drawing в документе». Если шаблон не содержал {%stamp_img}, последним
  // оказывался ЛОГОТИП — и пост-обработка навешивала на него размер печати,
  // а сама печать оставалась 142 мм. Теперь ищем строго по имени картинки
  // (stamp/sign/obs_stamp) и по нулевому размеру не угадываем.
  {
    let xml = outZip.file('word/document.xml').asText();
    const ps = xml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || [];

    // Абзац, в котором лежит именно печать: в `wp:docPr name` или в rels
    // фигурирует имя файла печати.
    const isStampPara = (p) => /name="[^"]*(stamp|sign|obs_stamp)/i.test(p)
      || /image_generated|stamp\.png|signature\.png/i.test(p);

    const stampPara = [...ps].reverse().find(isStampPara)
      || (ps.filter((p) => /w:drawing/.test(p)).length >= 2
        ? [...ps].reverse().find((p) => /w:drawing/.test(p))
        : null);

    if (stampPara) {
      const stampRun = (stampPara.match(/<w:r\b[^>]*>(?:(?!<\/w:r>)[\s\S])*?<w:drawing>[\s\S]*?<\/w:drawing>(?:(?!<\/w:r>)[\s\S])*?<\/w:r>/) || [''])[0];
      // Хост: абзац с должностью или ФИО директора.
      //
      // V488: ищем ТОЛЬКО среди абзацев БЕЗ картинки. Раньше берёлся
      // `[...ps].reverse().find(...)`, то есть последний подходящий, — а им
      // оказывался сам абзац с печатью. Якорь вставлялся туда же, абзац
      // удалялся (`xml.replace(stampPara, '')`) вместе с только что
      // вставленным якорем, и печать оставалась 42 мм inline на второй
      // странице — ровно та жалоба, из-за которой правим.
      const noDrawing = [...ps].filter((p) => !/w:drawing/.test(p));
      // V492: факсимиле ставим в ПУСТУЮ ячейку подписи (между должностью и
      // ФИО), а не в ячейку с ФИО.
      //
      // Дефект 12.11.2026 (Д. Путков: «внизу Генеральный директор и Кудряшов
      // О.С. в одной плоскости»): печать вставлялась в абзац ФИО, картинка
      // занимает 5 см по высоте, и ФИО поднималось на ~24 pt относительно
      // должности. Пустая ячейка между ними — ровно то место, где стоит
      // оттиск: подпись и должность остаются на одной линии.
      const emptyCellPara = noDrawing.find((p) => {
        const t = p.replace(/<[^>]+>/g, '').trim();
        if (t) return false;
        // Только в пределах таблицы подписи.
        const at = xml.indexOf(p);
        return at > 0 && xml.lastIndexOf('<w:tbl>', at) > xml.lastIndexOf('</w:tbl>', at);
      });
      const hostPara = emptyCellPara || noDrawing.reverse().find((p) => {
        const t = p.replace(/<[^>]+>/g, '').trim();
        return /Генеральный директор|Директор|Путков|Кудряшов|Гажилиев|[А-ЯЁ][а-яё]+\s+[А-ЯЁ]\.[А-ЯЁ]\./.test(t);
      }) || noDrawing.find((p) => p.replace(/<[^>]+>/g, '').trim());
      if (stampRun && hostPara) {
        // V492: Ø печати 50 мм — Д. Путков 12.11.2026.
        // compact=2: 40 мм, чтобы факсимиле не выталкивало лист (23.11.2026).
        const CM = 360000;
        const diam = stampCm;
        const aspect = 1586 / 1114;
        const hEmu = Math.round(diam * CM);
        const wEmu = Math.round(diam * aspect * CM);
        const over = stampRun.replace(
          /<wp:(?:inline|anchor)\b([^>]*)>([\s\S]*?)<\/wp:(?:inline|anchor)>/,
          (m, attrs, inner) => {
            const clean = inner
              .replace(/<wp:simplePos[^/]*\/>/g, '')
              .replace(/<wp:positionH\b[\s\S]*?<\/wp:positionH>/g, '')
              .replace(/<wp:positionV\b[\s\S]*?<\/wp:positionV>/g, '')
              .replace(/<wp:wrap\w*[^/]*\/>/g, '')
              // V490: effectExtent тоже вычищаем — иначе он остаётся от
              // шаблона и дублируется с тем, что добавляем ниже. Два
              // wp:effectExtent подряд схема CT_Anchor не допускает, и Word
              // отказывается открывать файл.
              .replace(/<wp:effectExtent\b[^/]*\/>/g, '')
              .replace(/<wp:extent\b[^/]*\/>/g, '');
            return `<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="251659264" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">`
              + `<wp:simplePos x="0" y="0"/>`
              // V490: relativeFrom="column", как у рабочего логотипа в шаблоне.
              // С "paragraph" Word отказывался открывать файл (проверено
              // Word 16.0 через COM: с column открывается, с paragraph — нет).
              + `<wp:positionH relativeFrom="column"><wp:posOffset>1100000</wp:posOffset></wp:positionH>`
              // V492: ставим оттиск по центру ячейки подписи и НЕ поднимаем:
              // при отрицательном смещении печать залезала на строку текста.
              + `<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>`
              + `<wp:extent cx="${wEmu}" cy="${hEmu}"/>`
              // V490: порядок по схеме CT_Anchor — effectExtent ПОСЛЕ extent и
              // ПЕРЕД wrap*. Раньше wrapNone шёл первым, Word на этом спотыкался.
              + `<wp:effectExtent l="0" t="0" r="0" b="0"/>`
              + `<wp:wrapNone/>`
              + clean
              + '</wp:anchor>';
          });

        // V490: `a:ext` внутри `pic:spPr` тоже должен получить реальный размер.
        // ImageModule оставляет там `cx="0" cy="0"`, и Word отказывается
        // открывать файл (нулевая картинка). Переносим wp:extent в a:ext.
        const overSized = over.replace(
          /(<pic:spPr\b[^>]*>[\s\S]*?<a:xfrm>[\s\S]*?)<a:ext cx="0" cy="0"\/>/,
          `$1<a:ext cx="${wEmu}" cy="${hEmu}"/>`
        );

        // V490: КРИТИЧНО — замены делаем функциями, а не строками.
        //
        // Класс ошибки: `String.prototype.replace(searchString, replacement)`
        // трактует `$&`, `$'`, `` $` `` и `$1` в СТРОКЕ ЗАМЕНЫ как спецсимволы.
        // В XML письма попадаются `$`, а хуже — сам `hostPara` содержит `$`-пары
        // в base64 картинки; подстановка съедала куски и рвала `</w:p>`.
        // Итог: `w:p` открыт 15, закрыт 14 → Word «Файл поврежден».
        // Функция-заменитель возвращает строку буквально, без интерпретации.
        xml = xml.replace(stampPara, () => '');

        // Вставляем факсимиле в конец ИМЕННО этого абзаца. Ищем последний
        // `</w:p>`, принадлежащий hostPara, а не первый вложенный.
        const hostClose = hostPara.lastIndexOf('</w:p>');
        if (hostClose >= 0) {
          const patchedHost = hostPara.slice(0, hostClose) + overSized + hostPara.slice(hostClose);
          xml = xml.replace(hostPara, () => patchedHost);
        }
        outZip.file('word/document.xml', xml);
      }
    }
  }

  // Пустой {%signature_img} (0 байт) ImageModule всё равно вставляет рисунок —
  // в документе остаётся ОСИРОТЕВШИЙ inline 22×22 мм с `r:embed`, который
  // ссылается на отсутствующий файл media. Word показывает его как битую
  // картинку, а рядом печать стоит ещё раз — «две печати».
  //
  // V488: убираем не только нулевые media, но и сами рисунки, чей rel
  // указывает на несуществующий файл (или чей файл пуст), затем чистим rels
  // и media, на которые больше никто не ссылается.
  {
    const xml2 = outZip.file('word/document.xml').asText();
    const relsFile = outZip.file('word/_rels/document.xml.rels');
    let rels = relsFile ? relsFile.asText() : '';
    let out = xml2;

    // 1. Нулевые media — в мусор.
    const dead = new Set();
    for (const n of Object.keys(outZip.files)) {
      if (!n.startsWith('word/media/')) continue;
      const f = outZip.file(n);
      if (!f || f.dir) continue;
      if (f.asUint8Array().length === 0) dead.add(n.split('/').pop());
    }
    // 2. rels, ведущие на мёртвый или несуществующий файл.
    const deadRel = new Set();
    for (const m of rels.matchAll(/<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="media\/([^"]+)"/g)) {
      const target = 'word/media/' + m[2];
      if (dead.has(m[2]) || !outZip.file(target) || !outZip.file(target).asUint8Array().length) {
        deadRel.add(m[1]);
        dead.add(m[2]);
      }
    }
    // 3. Вырезаем рисунки с такими rel и абзацы, ставшие пустыми.
    for (const rid of deadRel) {
      const re = new RegExp(
        `<w:p\\b[^>]*>(?:(?!<w:p\\b)[\\s\\S])*?r:embed="${rid}"[\\s\\S]*?</w:p>`, 'g');
      out = out.replace(re, '');
      out = out.replace(new RegExp(`<w:drawing>(?:(?!</w:drawing>)[\\s\\S])*?r:embed="${rid}"[\\s\\S]*?</w:drawing>`, 'g'), '');
    }
    // 4. Чистим rels и файлы, на которые больше нет ссылок.
    for (const rid of deadRel) {
      rels = rels.replace(new RegExp(`<Relationship\\b[^>]*Id="${rid}"[^>]*/>`, 'g'), '');
    }
    const stillUsed = new Set();
    for (const m of out.matchAll(/r:(?:embed|id|link)="([^"]+)"/g)) stillUsed.add(m[1]);
    for (const m of rels.matchAll(/<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="media\/([^"]+)"/g)) {
      if (!stillUsed.has(m[1])) {
        rels = rels.replace(new RegExp(`<Relationship\\b[^>]*Id="${m[1]}"[^>]*/>`, 'g'), '');
        dead.add(m[2]);
      }
    }
    for (const name of dead) outZip.remove('word/media/' + name);

    outZip.file('word/document.xml', out);
    if (relsFile) outZip.file('word/_rels/document.xml.rels', rels);
  }

  // Контроль: в документе не должно остаться ссылок на отсутствующие media —
  // иначе Word ругается «файл повреждён» и показывает пустые рамки.
  //
  // V488: последний проход. Пост-обработка печати удаляет абзац-источник
  // вместе с его рисунком, но `Relationship` в rels может остаться висеть
  // (rId13 → image_generated_2.png, файла нет). Word такое терпит молча, но
  // LibreOffice при конвертации в PDF падает. Вычищаем висячие rels.
  {
    let out = outZip.file('word/document.xml').asText();
    const relsFile = outZip.file('word/_rels/document.xml.rels');
    let rels = relsFile ? relsFile.asText() : '';
    const missing = [];
    for (const m of rels.matchAll(/<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="media\/([^"]+)"/g)) {
      const f = outZip.file('word/media/' + m[2]);
      if (!f || f.dir) missing.push({ rid: m[1], name: m[2] });
    }
    for (const { rid, name } of missing) {
      rels = rels.replace(new RegExp(`<Relationship\\b[^>]*Id="${rid}"[^>]*/>`, 'g'), '');
      outZip.remove('word/media/' + name);
    }
    if (missing.length) {
      outZip.file('word/_rels/document.xml.rels', rels);
      outZip.file('word/document.xml', out);
      console.warn('[obs-letter-docx] вычищены висячие rels:', missing.map((x) => x.rid).join(', '));
    }

    // Финальный self-check: каждый r:embed в тексте имеет файл за собой.
    const relTarget = new Map();
    for (const m of rels.matchAll(/<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="media\/([^"]+)"/g)) {
      relTarget.set(m[1], m[2]);
    }
    const broken = [];
    for (const m of out.matchAll(/r:embed="([^"]+)"/g)) {
      const target = relTarget.get(m[1]);
      if (!target || !outZip.file('word/media/' + target)) broken.push(m[1]);
    }
    if (broken.length) {
      throw new Error('DOCX собран с битыми ссылками на картинки: ' + broken.join(', '));
    }
  }

  // Один лист А4: поля снизу + при необходимости шрифт/интервалы (23.11.2026).
  {
    const xml = outZip.file('word/document.xml').asText();
    outZip.file('word/document.xml', applyObsOnePageFit(xml, compactStep));
  }

  return outZip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

module.exports = { generateObsLetterDocx, TPL_DEFAULT, applyObsOnePageFit, COMPACT_STAMP_CM };

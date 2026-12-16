'use strict';

/**
 * src/services/closing-bland.js
 *
 * V500: письмо закрывающих на бланке ОБС — но с произвольным текстом.
 *
 * ЗАЧЕМ ОТДЕЛЬНЫЙ ФАЙЛ. `obs-letter-docx.generateObsLetterDocx(db, docId, …)`
 * жёстко привязан к строке реестра: он берёт счёт, суммы, лимит ОБС и собирает
 * специфический текст «письмо для оплаты через ОБС». Для претензии и запроса
 * документов нужен ДРУГОЙ текст на ТОМ ЖЕ бланке.
 *
 * ЧТО ЗДЕСЬ. Рендер шаблона `obs-letter-tpl.docx` (логотип «Асгард-Сервис»,
 * реквизиты, подпись, печать, поля 2 см) с телом, которое передаёт вызывающий.
 * Пост-обработка повторяет то, что уже проверено на письмах ОБС, потому что
 * шаблон один и тот же:
 *   • отступ шапки 7.6 см — иначе текст уезжает под логотип;
 *   • пустые рисунки от неиспользованных тегов вырезаются — иначе Word
 *     ругается «Файл повреждён»;
 *   • пустое «Исп.:» не остаётся висеть.
 *
 * ПОЧЕМУ НЕ ПЕРЕИСПОЛЬЗУЮ `generateObsLetterDocx` С ФЛАГОМ. Там текст письма
 * про ОБС зашит в `buildLetterBlocks` (перечень, лимит, «Оплату просим
 * провести с ОБС»). Вклиниваться в него флагом — значит получить письмо-
 * франкенштейна, где половина про ОБС, половина про документы. Чище: общий
 * рендер шаблона + свой текст.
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

const TPL_OBS = path.join(__dirname, '..', '..', 'templates', 'obs-letter-tpl.docx');
const TPL_FALLBACK = path.join(__dirname, '..', '..', 'templates', 'customer-letter-tpl.docx');

function safeText(v) {
  return v == null ? '' : String(v);
}

/** Абзацы шаблона. Тот же формат `{text}`, что ждёт цикл в docx. */
function asParas(arr) {
  return (Array.isArray(arr) ? arr : [])
    .map((t) => ({ text: safeText(t) }))
    .filter((p) => p.text.trim() !== '');
}

/**
 * Рендер письма на бланке ОБС.
 *
 * @param {object} args
 * @param {string} args.number     — «АС-2026-11-137» или «261117-01»
 * @param {string} [args.dateText] — «17 ноября 2026 г.»
 * @param {string} args.subject    — заголовок документа
 * @param {string[]} args.paragraphs — тело, абзацами
 * @param {string} [args.greeting] — обращение (по умолчанию «Уважаемые коллеги!»)
 * @param {string} [args.closing]  — завершающая фраза
 * @param {string} [args.recipient] — кому (полное имя юрлица)
 * @param {object} [args.signer]   — { name, position }
 * @param {object} [args.executor] — { name, phone, email }
 * @param {object} [args.company]  — реквизиты (иначе из настроек)
 * @param {object} [args.db]       — для загрузки настроек
 * @returns {Promise<Buffer>}
 */
async function renderClosingLetterDocx(args) {
  const a = args || {};

  // Реквизиты бланка берём из ТОГО ЖЕ профиля, что и письма ОБС: там банк,
  // КПП, ОГРН. Упрощённый контекст (`loadCompanyContext` из closing-send) их
  // не содержит — из-за этого в шапке печаталось «КПП: undefined» и пустые
  // «р/с · к/с · БИК».
  const profile = await _shared.loadCompanyProfile(a.db);
  const company = {
    ...(a.company || {}),
    name_short: profile.name_short,
    name_full: profile.name_full,
    inn: profile.inn,
    kpp: profile.kpp,
    ogrn: profile.ogrn,
    legal_address: profile.legal_address,
    phone: profile.phone,
    email: profile.email,
    bank_name: profile.bank_name,
    bank_rs: profile.bank_rs,
    bank_ks: profile.bank_ks,
    bank_bik: profile.bank_bik,
  };
  const gendir = a.signer && a.signer.name
    ? { name: a.signer.name, position: a.signer.position || 'Генеральный директор' }
    : await _shared.loadAsgardGendir(a.db);

  const templatePath = fs.existsSync(TPL_OBS) ? TPL_OBS : TPL_FALLBACK;
  if (!fs.existsSync(templatePath)) {
    throw new Error('Шаблон бланка не найден: ' + templatePath);
  }
  // Исполнитель (`Исп.:`) — ответственный за документы, а не тот, кто нажал
  // кнопку. Заказчик 17.11.2026: «в подписи указывай ответственного за
  // документы». В бланке пустой «Исп.» недопустим, поэтому если офис-менеджер
  // не найден, подставляем контакты компании, а не оставляем прочерк.
  // Явный `args.executor` перекрывает профиль (письмо по тендеру #2250 и т.п.).
  const executor = {
    name: (a.executor && a.executor.name) || company.office_manager || '',
    phone: (a.executor && a.executor.phone) || company.office_phone || company.phone || '',
    email: (a.executor && a.executor.email) || company.office_email || company.email || '',
  };

  const dateText = a.dateText || _shared.formatRuDate(new Date());

  // Тело письма. Шаблон ОБС НЕ имеет универсального цикла `body_paragraphs`:
  // он ждёт смысловые блоки `intro_paragraphs`, `items`, `invoice_paragraphs`,
  // `outro_paragraphs`, `request_paragraphs` и один тег `text`. Если положить
  // текст в несуществующий ключ, письмо выйдет ПУСТЫМ (проверено на PDF:
  // осталась только шапка и подпись).
  //
  // ВАЖНО: шаблон САМ печатает `{recipient_greeting}` перед блоком
  // `intro_paragraphs`. Если положить обращение ещё и в intro, оно выйдет
  // дважды («Уважаемые коллеги! Уважаемые коллеги!») — проверено на PDF.
  // Поэтому greeting идёт ТОЛЬКО в `recipient_greeting`, а в intro — тело.
  const intro = [];
  for (const p of a.paragraphs || []) intro.push(p);
  const outro = a.closing ? [a.closing] : [];

  const payload = {
    letter_number: safeText(a.number),
    // Неразрывные пробелы в дате: иначе Word переносит «г.» на новую строку.
    letter_date_short: safeText(String(dateText).replace(/ /g, '\u00A0')),
    company_org_short: safeText(company.name_short),

    header_subline: '',
    // Тендерные строки письма ОБС в этом документе не нужны.
    procedure_number: '',
    lot_number: '',
    lot_title: '',
    hide_procurement_block: '1',

    letter_kind_title: safeText(a.subject),
    letter_kind_sub: '',

    customer_full_name: safeText(a.recipient),
    recipient_name_short: 'Уважаемые коллеги!',
    recipient_note: [],
    recipient_greeting: safeText(a.greeting || 'Уважаемые коллеги!'),

    body_html: '',
    body_paragraphs: asParas(intro.concat(outro)),

    // Блоки, которые реально есть в шаблоне ОБС.
    intro_paragraphs: asParas(intro),
    items: [],
    invoice_paragraphs: [],
    outro_paragraphs: asParas(outro),
    request_paragraphs: [],
    procurement_intro: [],
    procurement_lot: [],
    project_intro: '',
    project_outro: [],
    questions: [],

    gendir_name: safeText(gendir.name),
    gendir_position: safeText(gendir.position),
    executor_name: safeText(executor.name || ''),
    executor_phone_email: safeText(
      [executor.phone || '', executor.email || ''].filter(Boolean).join(' · ')),

    bank_name: company.bank_name || '',
    bank_account: company.bank_rs || '',
    bank_corr_account: company.bank_ks || '',
    bank_bik: company.bank_bik || '',
    company_inn: company.inn || '',
    company_kpp: company.kpp || '',
    // Шаблон печатает эту строку как есть. Пустой КПП давал «7736244785 / undefined»
    // (проверено на PDF), поэтому склеиваем аккуратно.
    company_inn_kpp: [company.inn, company.kpp].filter(Boolean).join(' / '),
    company_bank_name: company.bank_name || '',
    company_bank_account: company.bank_rs || '',
    company_bank_corr_account: company.bank_ks || '',
    company_bank_bic: company.bank_bik || '',
    company_ogrn: company.ogrn || '',
    company_address: company.legal_address || '',
    company_phone: company.phone || '',
    company_email: company.email || '',

    invoice_number: '',
    amount_gross: '0.00',
    vat_amount: '0.00',
    vat_rate: '0',

    signature_img: 'signature.png',
    stamp_img: 'stamp.png',
    logo_img: 'asgard_logo.png',
  };

  const { Docxtemplater, PizZip, ImageModule } = _loadLibs();
  const compactStepArg = Number(a.compact_step);
  const compactForStamp = Number.isFinite(compactStepArg) ? compactStepArg : 1;
  const imageModule = new ImageModule(_buildImageOpts(true, true, compactForStamp));

  const zip = new PizZip(fs.readFileSync(templatePath, 'binary'));
  const docx = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    modules: [imageModule],
    nullGetter: () => '',
  });
  docx.render(payload);

  const outZip = docx.getZip();

  // ── Отступ шапки от плавающего логотипа ────────────────────────────────
  // Тот же дефект, что и в письмах ОБС: логотип — anchor ~7.4 см, реквизиты
  // выровнены на всю ширину и уезжают под него. Лечим отступом 7.6 см.
  {
    let xml = outZip.file('word/document.xml').asText();
    const HEAD_TEXT = /(^|\s)(ООО|ПАО|АО|ИП)\s|ИНН\s*\/\s*КПП|^р\/с\s|^к\/с\s|^БИК\s|e-mail:|^\d{6},\s/;
    const tblAt = xml.indexOf('Исх. №');
    const headLimit = tblAt > 0 ? xml.lastIndexOf('<w:tbl>', tblAt) : xml.length;
    let fixed = 0;
    let out = '';
    let cursor = 0;
    for (const m of xml.matchAll(/<w:p\b[^>]*>(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/g)) {
      if (m.index == null) continue;
      out += xml.slice(cursor, m.index);
      cursor = m.index + m[0].length;
      const p = m[0];
      const text = p.replace(/<[^>]+>/g, '').trim();
      const isHeader = m.index < headLimit && text.length > 0
        && HEAD_TEXT.test(text) && !/w:drawing/.test(p) && !/<w:ind\b/.test(p);
      if (!isHeader) { out += p; continue; }
      fixed += 1;
      out += /<w:pPr>/.test(p)
        ? p.replace(/<w:pPr>/, '<w:pPr><w:ind w:left="4320"/>')
        : p.replace(/^(<w:p\b[^>]*>)/, '$1<w:pPr><w:ind w:left="4320"/></w:pPr>');
    }
    out += xml.slice(cursor);
    if (fixed) outZip.file('word/document.xml', out);
  }

  // ── Уместить на 1 лист (как письма ОБС) ───────────────────────────────
  // Длинное тело + печать 5 см иначе уезжают на 2-ю страницу.
  {
    const { applyObsOnePageFit } = require('./obs-letter-docx');
    let xml = outZip.file('word/document.xml').asText();
    const step = Number(a.compact_step);
    const compact = Number.isFinite(step) ? step : 1;
    xml = applyObsOnePageFit(xml, compact);
    outZip.file('word/document.xml', xml);
  }

  // ── Пустые рисунки и висячее «Исп.:» ───────────────────────────────────
  {
    const xml = outZip.file('word/document.xml').asText();
    const relsFile = outZip.file('word/_rels/document.xml.rels');
    let rels = relsFile ? relsFile.asText() : '';
    const badRid = new Set();
    for (const m of rels.matchAll(/<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="media\/([^"]+)"/g)) {
      const f = outZip.file('word/media/' + m[2]);
      if (!f || f.dir || f.asUint8Array().length === 0) badRid.add(m[1]);
    }
    let out = xml;
    for (const rid of badRid) {
      out = out.replace(
        new RegExp(`<w:drawing>(?:(?!</w:drawing>)[\\s\\S])*?r:embed="${rid}"[\\s\\S]*?</w:drawing>`, 'g'), '');
      rels = rels.replace(new RegExp(`<Relationship\\b[^>]*Id="${rid}"[^>]*/>`, 'g'), '');
    }
    if (!payload.executor_name && !payload.executor_phone_email) {
      out = out.replace(/<w:p\b[^>]*>(?:(?!<\/w:p>)[\s\S])*?Исп\.:(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/g, '');
    }
    if (out !== xml) outZip.file('word/document.xml', out);
    if (badRid.size && relsFile) outZip.file('word/_rels/document.xml.rels', rels);
  }

  return outZip.generate({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
}

/**
 * Параметры картинок для ImageModule. Тот же контракт, что в письмах ОБС:
 * комбинированная печать+подпись (`obs_stamp_sign.png`), логотип — уже в шаблоне.
 * Размер [0,0] нельзя — docxtemplater рисует пустой блок, факсимиле пропадает
 * (класс дефекта 08.12.2026, письмо АС-2026-12-233).
 */
function _buildImageOpts(withSignature, withStamp, compactStep) {
  const imgDir = path.join(__dirname, '..', '..', 'public', 'assets', 'img');

  function load(file) {
    try {
      const p = path.join(imgDir, file);
      return fs.existsSync(p) ? fs.readFileSync(p) : Buffer.alloc(0);
    } catch (_) { return Buffer.alloc(0); }
  }

  const combined = load('obs_stamp_sign.png');
  const hasCombined = combined && combined.length > 0;
  // Как в obs-letter-docx: на compact=2 печать 4 см, иначе 5.
  const step = Math.max(0, Math.min(2, Number(compactStep) || 0));
  const stampCm = step >= 2 ? 4.0 : 5.0;

  return {
    centered: false,
    getImage(tagValue, tagName) {
      if (tagName === 'stamp_img' || tagValue === 'stamp.png') {
        if (!withStamp && !withSignature) return Buffer.alloc(0);
        if (hasCombined) return combined;
        return withStamp ? load('stamp.png') : Buffer.alloc(0);
      }
      if (tagName === 'signature_img' || tagValue === 'signature.png') {
        if (hasCombined) return Buffer.alloc(0);
        return withSignature ? load('signature.png') : Buffer.alloc(0);
      }
      if (tagName === 'logo_img' || tagValue === 'asgard_logo.png') {
        return Buffer.alloc(0); // логотип уже в шаблоне ОБС
      }
      return Buffer.alloc(0);
    },
    // Сигнатура image-module-free: getSize(img, tagValue, tagName)
    getSize(_img, tagValue, tagName) {
      const name = tagName || tagValue;
      if (name === 'stamp_img' || tagValue === 'stamp.png') {
        const pt = stampCm / 2.54 * 72;
        return hasCombined
          ? [Math.round(pt * 1.42), Math.round(pt)]
          : [Math.round(pt), Math.round(pt)];
      }
      if (name === 'signature_img' || tagValue === 'signature.png') return [113, 42];
      return [1, 1];
    },
  };
}

/**
 * DOCX → PDF тем же LibreOffice, что у писем ОБС. Возвращает true, если файл
 * создан. Ошибка не валит отправку: docx всё равно уходит.
 */
async function convertToPdf(docxPath, outPath) {
  try {
    const dir = path.dirname(outPath);
    const made = _shared.convertDocxToPdf(docxPath, dir);
    if (!made) return false;
    if (path.resolve(made) !== path.resolve(outPath)) {
      fs.copyFileSync(made, outPath);
      try { fs.unlinkSync(made); } catch (_) { /* */ }
    }
    return fs.existsSync(outPath);
  } catch (_) {
    return false;
  }
}

module.exports = {
  renderClosingLetterDocx,
  convertToPdf,
  TPL_OBS,
};

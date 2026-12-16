'use strict';

/**
 * Фирменный бланк протокола — ОДИН источник истины для .docx и веб-предпросмотра.
 *
 * Форма взята из действующего бланка компании (протокол совещания от 03.11.2026):
 *   • слева логотип «АСГАРД-СЕРВИС» (~210 × 128 pt), он выступает за текстовое поле;
 *   • справа девятью строками реквизиты: наименование, адрес, ИНН/КПП, банк, счета,
 *     БИК, e-mail, телефон — выключка по правому краю, 8 pt;
 *   • под шапкой горизонтальная линейка;
 *   • далее по центру «ПРОТОКОЛ …», ниже «от ДД.ММ.ГГГГ г.»;
 *   • блок полей (Тема, Присутствовали, Секретарь, Ответственный), каждый заголовок
 *     полужирный, значение обычным шрифтом;
 *   • вопросы: «Вопрос N: …» → «Решили:» → нумерованные пункты →
 *     «Ответственный(ые): …» / «Дедлайн: …».
 *
 * Почему отдельный модуль:
 *   Раньше шапка отсутствовала вовсе, а реквизиты компании дублировались бы в трёх
 *   местах (docx, печать, экран). Здесь они собираются один раз и раздаются всем.
 *
 * Реквизиты берутся из settings.company_profile через letter/_shared — того же
 * источника, что у официальных писем. Зависимость загружается ЛЕНИВО: тесты .docx
 * не должны требовать DB_PASSWORD (letter/_shared при импорте читает ../db,
 * а тот делает process.exit(1) без пароля).
 */

const fs = require('fs');
const path = require('path');

/* Размеры бланка, снятые с эталонного PDF (единицы — пункты, 1 pt = 12700 EMU) */
const LOGO_WIDTH_PT = 210;
const LOGO_ASPECT = 542 / 331;            // обрезанный ассет protocol_letterhead_logo.png
const LOGO_HEIGHT_PT = Math.round((LOGO_WIDTH_PT / LOGO_ASPECT) * 10) / 10;
const EMU_PER_PT = 12700;

const LOGO_REL_ID = 'rIdLogo';
const LOGO_PART = 'word/media/protocol_logo.png';

/* Дефолт — ровно тот, что напечатан на бланке. Нужен, когда settings недоступны
   (тесты, первичная установка, ошибка чтения настроек). */
const FALLBACK = {
  name_short: 'ООО «АСГАРД-Сервис»',
  address: '105082, г. Москва, ул. Большая Почтовая, д. 55/59, стр. 1, пом. 37',
  inn: '7736244785',
  kpp: '770101001',
  bank_name: 'АО «Альфа-Банк»',
  bank_account: '40702810502260000343',
  bank_corr_account: '30101810200000000593',
  bank_bic: '044525593',
  email: 'info@asgard-service.com',
  phone: '+7 (499) 322-30-62'
};

/**
 * Реквизиты для бланка.
 *
 * Возвращает ПЛОСКИЙ объект с адресом одной строкой и счетами без приставок
 * «р/с»/«к/с» — приставки добавляет вёрстка, иначе они задвоятся при смене источника.
 *
 * @param {object} [dbClient] — pg pool/клиент; без него берутся дефолты бланка
 * @returns {Promise<object>}
 */
async function loadLetterheadProfile(dbClient) {
  let p = null;
  if (dbClient) {
    try {
      // Ленивый require: см. комментарий в шапке файла.
      const shared = require('./letter/_shared');
      p = await shared.loadCompanyProfile(dbClient);
    } catch (e) {
      // Бланк не должен ломать выгрузку протокола из-за недоступных настроек.
      if (process.env.PROTOCOL_LETTERHEAD_DEBUG) {
        console.warn('[protocol-letterhead] профиль компании недоступен:', e.message);
      }
      p = null;
    }
  }
  const raw = (p && p.raw) || {};
  const bank = (p && p.bank) || {};

  const short = String(
    (p && p.name_short)
    || raw.name_short
    || raw.name
    || FALLBACK.name_short
  ).trim();

  const address = String(
    (p && p.legal_address)
    || raw.legal_address
    || raw.address
    || FALLBACK.address
  ).replace(/\s+/g, ' ').trim();

  const inn = String((p && p.inn) || raw.inn || FALLBACK.inn).trim();
  const kpp = String((p && p.kpp) || raw.kpp || FALLBACK.kpp).trim();

  return {
    name_short: short,
    address,
    inn,
    kpp,
    bank_name: String(bank.name || (p && p.bank_name) || FALLBACK.bank_name).trim(),
    bank_account: String(bank.account || (p && p.bank_rs) || FALLBACK.bank_account).trim(),
    bank_corr_account: String(
      bank.corr_account || (p && p.bank_ks) || FALLBACK.bank_corr_account
    ).trim(),
    bank_bic: String(bank.bik || (p && p.bank_bik) || FALLBACK.bank_bic).trim(),
    email: String((p && p.email) || raw.email || FALLBACK.email).trim(),
    phone: String((p && p.phone) || raw.phone || FALLBACK.phone).trim(),
    /* Для веб-предпросмотра: картинка отдаётся статикой, а не из архива .docx */
    logo_url: '/assets/img/protocol_letterhead_logo.png'
  };
}

/**
 * Строки правого блока реквизитов — ровно как на бланке.
 * Пустые значения не печатаем: «ИНН / КПП: / » в документе выглядит браком.
 */
function requisitesLines(profile) {
  const p = profile || {};
  const f = (k) => String(p[k] == null ? '' : p[k]).trim();
  const lines = [];
  if (f('name_short')) lines.push(f('name_short'));
  if (f('address')) lines.push(f('address'));
  if (f('inn') || f('kpp')) {
    lines.push('ИНН / КПП: ' + [f('inn'), f('kpp')].filter(Boolean).join(' / '));
  }
  if (f('bank_name')) lines.push(f('bank_name'));
  if (f('bank_account')) lines.push('р/с ' + f('bank_account'));
  if (f('bank_corr_account')) lines.push('к/с ' + f('bank_corr_account'));
  if (f('bank_bic')) lines.push('БИК ' + f('bank_bic'));
  if (f('email')) lines.push('e-mail: ' + f('email'));
  if (f('phone')) lines.push('тел.: ' + f('phone'));
  return lines;
}

/* ── DOCX-примитивы (чистые функции, без БД) ───────────────────────────────── */

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function emu(pt) {
  return Math.round(pt * EMU_PER_PT);
}

/** Пропорциональный размер встроенной картинки */
function logoExtent() {
  return { w: emu(LOGO_WIDTH_PT), h: emu(LOGO_HEIGHT_PT), widthPt: LOGO_WIDTH_PT, heightPt: LOGO_HEIGHT_PT };
}

/**
 * Встроенный (inline) рисунок. Не плавающий: в таблице шапки он ведёт себя
 * предсказуемо и не наезжает на реквизиты при любом рендерере.
 */
function drawingLogo(relId, name) {
  const { w, h } = logoExtent();
  const id = String((name || 'logo').replace(/[^a-zA-Z0-9]/g, '')) || 'logo';
  return '<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">'
    + `<wp:extent cx="${w}" cy="${h}"/>`
    + '<wp:effectExtent l="0" t="0" r="0" b="0"/>'
    + `<wp:docPr id="1" name="Логотип ${esc(id)}"/>`
    + '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>'
    + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
    + '<pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="protocol_logo.png"/><pic:cNvPicPr/></pic:nvPicPr>'
    + `<pic:blipFill><a:blip r:embed="${esc(relId)}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
    + '<pic:spPr><a:xfrm><a:off x="0" y="0"/>'
    + `<a:ext cx="${w}" cy="${h}"/></a:xfrm>`
    + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>'
    + '</a:graphicData></a:graphic></wp:inline></w:drawing>';
}

/** Абзац правого блока: 8 pt, выключка вправо, плотный интерлиньяж */
function requisitesParagraph(profile) {
  const lines = requisitesLines(profile);
  if (!lines.length) return '';
  const runs = lines.map((line, i) => {
    const br = i < lines.length - 1 ? '<w:br/>' : '';
    return '<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/>'
      + '<w:sz w:val="15"/><w:szCs w:val="15"/><w:color w:val="262626"/></w:rPr>'
      + `<w:t xml:space="preserve">${esc(line)}</w:t>${br}</w:r>`;
  }).join('');
  return '<w:p><w:pPr><w:jc w:val="right"/>'
    + '<w:spacing w:before="0" w:after="0" w:line="220" w:lineRule="auto"/>'
    + '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="15"/></w:rPr></w:pPr>'
    + runs + '</w:p>';
}

/**
 * Шапка бланка: таблица 1×2 без границ — логотип слева, реквизиты справа.
 * Отрицательный отступ таблицы выносит логотип за текстовое поле, как на бланке.
 *
 * @param {object} profile — реквизиты компании
 * @param {boolean} [withLogo=true] — вставлять картинку (файл может отсутствовать)
 */
function letterheadTable(profile, withLogo = true) {
  const { widthPt } = logoExtent();
  /* Колонки: логотип + остаток полосы набора (11906 − 850 − 850 = 10206 twips ≈ 510 pt) */
  const logoCol = withLogo ? Math.round((widthPt + 10) * 20) : 0;
  const textCol = 10206 - logoCol;
  const logoCell = withLogo
    ? `<w:tc><w:tcPr><w:tcW w:w="${logoCol}" w:type="dxa"/>`
      + '<w:vAlign w:val="top"/></w:tcPr>'
      + '<w:p><w:pPr><w:spacing w:before="0" w:after="0"/><w:jc w:val="left"/></w:pPr>'
      + `<w:r><w:rPr><w:noProof/></w:rPr>${drawingLogo(LOGO_REL_ID, 'шапка')}</w:r>`
      + '</w:p></w:tc>'
    : '';
  const grid = withLogo
    ? `<w:gridCol w:w="${logoCol}"/><w:gridCol w:w="${textCol}"/>`
    : `<w:gridCol w:w="${textCol}"/>`;
  return '<w:tbl>'
    + '<w:tblPr>'
    + `<w:tblW w:w="${10206}" w:type="dxa"/>`
    + '<w:tblInd w:w="-680" w:type="dxa"/>'
    + '<w:tblLayout w:type="fixed"/>'
    + '<w:tblBorders>'
    + ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
      .map((s) => `<w:${s} w:val="none" w:sz="0" w:space="0" w:color="auto"/>`).join('')
    + '</w:tblBorders>'
    + '<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="0" w:type="dxa"/>'
    + '<w:bottom w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar>'
    + '</w:tblPr>'
    + '<w:tblGrid>' + grid + '</w:tblGrid>'
    + '<w:tr>'
    + logoCell
    + `<w:tc><w:tcPr><w:tcW w:w="${textCol}" w:type="dxa"/>`
    + '<w:vAlign w:val="center"/></w:tcPr>'
    + requisitesParagraph(profile)
    + '</w:tc></w:tr></w:tbl>';
}

/** Горизонтальная линейка под шапкой */
function letterheadRule() {
  return '<w:p><w:pPr><w:pBdr>'
    + '<w:bottom w:val="single" w:sz="8" w:space="1" w:color="404040"/>'
    + '</w:pBdr><w:spacing w:before="60" w:after="200" w:line="240" w:lineRule="auto"/>'
    + '<w:rPr><w:sz w:val="4"/></w:rPr></w:pPr></w:p>';
}

/**
 * Полный блок шапки для .docx.
 * @param {object} profile — реквизиты
 * @param {boolean} [withLogo=true]
 */
function buildLetterheadXml(profile, withLogo = true) {
  return letterheadTable(profile, withLogo) + letterheadRule();
}

/* ── Служебное: части пакета для картинки ─────────────────────────────────── */

/**
 * Прочитать логотип с диска.
 * @returns {{data:Buffer, ext:string}|null} null — если файла нет (бланк соберётся без картинки)
 */
function readLogoBinary() {
  const candidates = [
    path.join(__dirname, '..', '..', 'public', 'assets', 'img', 'protocol_letterhead_logo.png'),
    path.join(__dirname, '..', '..', 'public', 'assets', 'img', 'obs_letterhead_logo.png')
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return { data: fs.readFileSync(p), ext: 'png', file: p };
    } catch (_) { /* пробуем следующий */ }
  }
  return null;
}

module.exports = {
  LOGO_WIDTH_PT,
  LOGO_HEIGHT_PT,
  LOGO_REL_ID,
  LOGO_PART,
  FALLBACK,
  loadLetterheadProfile,
  requisitesLines,
  buildLetterheadXml,
  letterheadTable,
  letterheadRule,
  requisitesParagraph,
  drawingLogo,
  readLogoBinary,
  logoExtent
};

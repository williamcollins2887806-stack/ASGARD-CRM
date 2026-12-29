'use strict';

/**
 * Бланк согласия — файл компании «Согласие на БД».
 * Текст и оформление не меняем. Подставляем только пустые поля карточки.
 */

const COMPANY_FALLBACK = {
  name: 'ООО «Асгард-Сервис»',
  inn: '7736244785',
  ogrn: '1157746388128',
  address: '105082, г. Москва, ул. Большая Почтовая, д. 55/59, строение 1, пом. 37',
};

function xml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function filled(value, blank) {
  const text = String(value == null ? '' : value).trim();
  return text || blank;
}

function ruDate(value) {
  if (!value) return '';
  const raw = String(value).slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!m) return raw;
  return m[3] + '.' + m[2] + '.' + m[1];
}

function moscowToday() {
  const iso = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });
  return ruDate(iso);
}

function passportCode(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 6) return digits.slice(0, 3) + '-' + digits.slice(3);
  return String(value || '').trim();
}

function parseProfile(raw) {
  let data = raw;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (_) { return {}; }
  }
  if (data && typeof data.value_json === 'string') {
    try { data = JSON.parse(data.value_json); } catch (_) { /* оставляем внешний объект */ }
  }
  return data && typeof data === 'object' ? data : {};
}

async function loadCompany(db) {
  const { rows } = await db.query("SELECT value_json FROM settings WHERE key = 'company_profile'");
  const profile = rows.length ? parseProfile(rows[0].value_json) : {};
  return {
    name: filled(profile.company_name || profile.name, COMPANY_FALLBACK.name),
    inn: filled(profile.inn, COMPANY_FALLBACK.inn),
    ogrn: filled(profile.ogrn, COMPANY_FALLBACK.ogrn),
    address: filled(profile.address || profile.legal_address, COMPANY_FALLBACK.address),
  };
}

function moscowParts() {
  const iso = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const months = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  if (!m) return null;
  return { day: m[3], month: months[Number(m[2]) - 1], year: m[1] };
}

function replaceOnce(xmlText, from, to) {
  const at = xmlText.indexOf(from);
  if (at < 0) throw new Error('В бланке согласия нет поля: ' + from.slice(0, 40));
  return xmlText.slice(0, at) + to + xmlText.slice(at + from.length);
}

function fillOrKeep(value, blank) {
  const text = String(value == null ? '' : value).trim();
  return text ? xml(text) : blank;
}

function buildDocx(data) {
  const fs = require('fs');
  const path = require('path');
  const PizZip = require('pizzip');
  const templatePath = path.join(__dirname, '../../../templates/biometric-consent-bd.docx');
  const zip = new PizZip(fs.readFileSync(templatePath));
  let doc = zip.file('word/document.xml').asText();

  const fio = String(data.fio || '').trim();
  if (fio) {
    doc = replaceOnce(doc, ',________________________________________________________________________________, ', ', ' + xml(fio) + ', ');
  }
  if (String(data.registration_address || '').trim()) {
    doc = replaceOnce(
      doc,
      'адрес регистрации ___________________________________________________________________, ',
      'адрес регистрации ' + xml(String(data.registration_address).trim()) + ', '
    );
  }
  if (String(data.residence_address || '').trim()) {
    doc = replaceOnce(
      doc,
      'адрес места жительства_______________________________________________________________,',
      'адрес места жительства ' + xml(String(data.residence_address).trim()) + ','
    );
  }

  const series = fillOrKeep(data.passport_series, '______');
  const number = fillOrKeep(data.passport_number, '___________');
  const issued = String(data.passport_issued || '').trim();
  const issuedHead = issued ? xml(issued.slice(0, 37)) : '_____________________________________';
  let issuedTail = '________________________________________________________ ';
  if (issued && issued.length <= 37) issuedTail = '';
  else if (issued.length > 37) issuedTail = xml(issued.slice(37).trim()) + ' ';
  doc = replaceOnce(
    doc,
    'паспорт серия ______ номер ___________, выдан (кем)_____________________________________  ',
    'паспорт серия ' + series + ' номер ' + number + ', выдан (кем) ' + issuedHead + '  '
  );
  doc = replaceOnce(
    doc,
    '________________________________________________________ дата выдачи _________________',
    issuedTail + 'дата выдачи ' + fillOrKeep(data.passport_date, '_________________')
  );

  if (fio) {
    doc = replaceOnce(
      doc,
      ' ___________________________</w:t></w:r><w:r w:rsidR="000E505B" w:rsidRPr="00F54551"><w:t>__________</w:t></w:r><w:r w:rsidRPr="00F54551"><w:t>__</w:t></w:r><w:r w:rsidR="000E505B" w:rsidRPr="00F54551"><w:t>___</w:t></w:r><w:r w:rsidRPr="00F54551"><w:t xml:space="preserve">_  </w:t>',
      ' ' + xml(fio) + '</w:t></w:r><w:r w:rsidR="000E505B" w:rsidRPr="00F54551"><w:t></w:t></w:r><w:r w:rsidRPr="00F54551"><w:t></w:t></w:r><w:r w:rsidR="000E505B" w:rsidRPr="00F54551"><w:t></w:t></w:r><w:r w:rsidRPr="00F54551"><w:t xml:space="preserve">  </w:t>'
    );
  }

  const today = moscowParts();
  if (today) {
    doc = replaceOnce(doc, '___» ____________ 20', xml(today.day) + '» ' + xml(today.month) + ' 20');
    doc = replaceOnce(doc, '>26</w:t>', '>' + xml(today.year.slice(2)) + '</w:t>');
  }

  zip.file('word/document.xml', doc);
  return zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function isDocx(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) return false;
  try {
    const PizZip = require('pizzip');
    const zip = new PizZip(buf);
    return !!zip.file('word/document.xml');
  } catch (_) {
    return false;
  }
}

function fileStem(fio) {
  return String(fio || 'сотрудник').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

module.exports = {
  loadCompany,
  buildDocx,
  isDocx,
  fileStem,
  moscowToday,
  ruDate,
  passportCode,
};

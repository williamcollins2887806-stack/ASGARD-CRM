'use strict';

/**
 * Распознавание исходящего акта / УПД / счёта из текста или XML ЭДО.
 * Переиспользует invoice-extract для сумм/ИНН, но заказчик = Покупатель
 * (не поставщик — мы сами продавец).
 */

const { extractInvoice, validInn, parseSum } = require('./invoice-extract');

function tidyName(s) {
  return String(s || '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,;:]+|[\s,;:]+$/g, '')
    .trim()
    .slice(0, 200);
}

function extractActNumber(text) {
  const t = String(text || '');
  const patterns = [
    /Акт\s*(?:выполненных\s*работ|об\s*оказании\s*услуг|сдачи[\-\s]*при[её]мки)?\s*№?\s*([0-9A-Za-zА-Яа-я/_\-]+)/i,
    /УПД\s*№?\s*([0-9A-Za-zА-Яа-я/_\-]+)/i,
    /Универсальный\s+передаточный\s+документ\s*№?\s*([0-9A-Za-zА-Яа-я/_\-]+)/i,
    /(?:^|\n)\s*№\s*([0-9]{6}\/[0-9]+)\b/m,
    /Сч[её]т(?:\-фактура)?\s*№?\s*([0-9A-Za-zА-Яа-я/_\-]+)/i
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (m && m[1] && !/^(от|от\.|дата)$/i.test(m[1])) {
      return String(m[1]).replace(/[.,;]+$/, '').trim().slice(0, 64);
    }
  }
  return null;
}

function extractActDate(text) {
  const t = String(text || '');
  const m =
    t.match(/(?:Акт|УПД|Сч[её]т)[^\n]{0,40}?от\s+(\d{1,2})[./](\d{1,2})[./](\d{2,4})/i)
    || t.match(/\bот\s+(\d{1,2})[./](\d{1,2})[./](\d{2,4})\b/i);
  if (!m) return null;
  let y = Number(m[3]);
  if (y < 100) y += 2000;
  return `${y}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
}

function extractBuyerBlock(text) {
  const t = String(text || '');
  // Блок «Покупатель» / «Заказчик» до следующего заголовка
  const m = t.match(
    /(?:Покупатель|Заказчик|Грузополучатель)\s*[:\-]?\s*([\s\S]{10,500}?)(?=\n\s*(?:Продавец|Исполнитель|Поставщик|Грузоотправитель|Банковские|Итого|Всего|Руководитель|Главный|М\.П\.|$))/i
  );
  return m ? m[1] : '';
}

function extractBuyerName(text) {
  const block = extractBuyerBlock(text) || String(text || '');
  const m = block.match(
    /((?:ООО|АО|ПАО|ЗАО|ОАО|ИП)\s*[«"]?[^»"\n,]{2,120}[»"]?)/i
  );
  if (m) return tidyName(m[1]);
  const inv = extractInvoice(text);
  return tidyName(inv.counterparty_name);
}

function extractBuyerInn(text, ownInns) {
  const own = new Set((ownInns || []).map((x) => String(x).replace(/\D/g, '')).filter(Boolean));
  const block = extractBuyerBlock(text) || String(text || '');
  const inns = [...block.matchAll(/\bИНН\s*[:/]?\s*(\d{10}|\d{12})\b/gi)].map((m) => m[1]);
  for (const inn of inns) {
    if (validInn(inn) && !own.has(inn)) return inn;
  }
  // fallback: любой валидный ИНН не наш
  const all = [...String(text || '').matchAll(/\b(\d{10}|\d{12})\b/g)].map((m) => m[1]);
  for (const inn of all) {
    if (validInn(inn) && !own.has(inn)) return inn;
  }
  return null;
}

function detectDocKind(text, fileName) {
  const t = `${fileName || ''} ${text || ''}`.toLowerCase();
  if (/упд|универсальн\w+\s+передаточн|on_nschfdoppr|on_akt/.test(t)) return 'upd';
  if (/акт\s*(выполненных|об\s*оказании|сдачи)/.test(t) || /\bакт\b/.test(t)) return 'act';
  if (/сч[её]т[\-\s]?фактур|сч[её]т\s*на\s*оплат|invoice/.test(t)) return 'invoice';
  return 'unknown';
}

/**
 * Минимальный разбор XML УПД / акта (ФНС ЭДО).
 * Достаём номер, дату, покупателя, суммы — без полной XSD-валидации.
 */
function extractFromXml(xml) {
  const s = String(xml || '');
  if (!/<[^>]+>/.test(s)) return null;

  const grab = (re) => {
    const m = s.match(re);
    return m ? String(m[1]).trim() : null;
  };

  const act_number =
    grab(/НомерДок="([^"]+)"/i)
    || grab(/НомерСчФ="([^"]+)"/i)
    || grab(/<НомерДок>([^<]+)</i)
    || grab(/<НомерСчФ>([^<]+)</i);

  let act_date = null;
  {
    const m = s.match(/Дата(?:Док|СчФ)="(\d{2})\.(\d{2})\.(\d{4})"/i);
    if (m) act_date = `${m[3]}-${m[2]}-${m[1]}`;
  }

  const buyerInn =
    grab(/ИдСв[^>]*>[\s\S]*?ИННЮЛ="(\d{10}|\d{12})"/i)
    || grab(/СвПокуп[\s\S]{0,800}?ИННЮЛ="(\d{10}|\d{12})"/i)
    || grab(/<СвПокуп[\s\S]*?ИННЮЛ="(\d{10}|\d{12})"/i);

  let buyerName =
    grab(/СвПокуп[\s\S]{0,400}?НаимОрг="([^"]+)"/i)
    || grab(/НаимОрг="([^"]+)"[^>]*>[\s\S]{0,200}?СвПокуп/i);

  const amount_gross =
    parseSum(grab(/СтТовУчНалВсего="([^"]+)"/i))
    || parseSum(grab(/<СтТовУчНалВсего>([^<]+)</i));
  const amount_net =
    parseSum(grab(/СтТовБезНДСВсего="([^"]+)"/i))
    || parseSum(grab(/<СтТовБезНДСВсего>([^<]+)</i));
  const vat_amount =
    parseSum(grab(/СумНал="([^"]+)"/i))
    || parseSum(grab(/<СумНал>([^<]+)</i));

  if (!act_number && !amount_gross && !buyerInn) return null;

  return {
    source: 'xml',
    doc_kind: /СчФ|УПД|ON_NSCHF/i.test(s) ? 'upd' : 'act',
    act_number: act_number || null,
    act_date: act_date || null,
    customer_name: tidyName(buyerName),
    customer_inn: buyerInn && validInn(buyerInn) ? buyerInn : null,
    amount_gross: amount_gross,
    amount_net: amount_net,
    vat_amount: vat_amount,
    confidence: 0.85
  };
}

/**
 * @param {string} text
 * @param {{ fileName?: string, ownInns?: string[] }} [opts]
 */
function extractOutgoingAct(text, opts) {
  const optsSafe = opts || {};
  const xmlHit = extractFromXml(text);
  if (xmlHit) return xmlHit;

  const inv = extractInvoice(text, optsSafe);
  const ownInns = optsSafe.ownInns || [];
  const act_number = extractActNumber(text) || inv.invoice_number || null;
  const act_date = extractActDate(text) || inv.invoice_date || null;
  const customer_name = extractBuyerName(text);
  const customer_inn = extractBuyerInn(text, ownInns) || (inv.inn && !ownInns.includes(inv.inn) ? inv.inn : null);

  let confidence = 0.2;
  if (act_number) confidence += 0.25;
  if (act_date) confidence += 0.15;
  if (customer_name) confidence += 0.15;
  if (customer_inn) confidence += 0.15;
  if (inv.amount_gross || inv.amount_net) confidence += 0.2;

  return {
    source: 'text',
    doc_kind: detectDocKind(text, optsSafe.fileName),
    act_number,
    act_date,
    customer_name: customer_name || null,
    customer_inn: customer_inn || null,
    amount_gross: inv.amount_gross,
    amount_net: inv.amount_net,
    vat_amount: inv.vat_amount,
    has_vat: inv.has_vat,
    invoice_number: inv.invoice_number || null,
    confidence: Math.min(1, confidence),
    lines: inv.lines || []
  };
}

/**
 * Нормализованные поля для формы / apply.
 * Суммы в CRM acts: amount = без НДС, total_amount = с НДС.
 */
function toDraftFields(extracted) {
  const e = extracted || {};
  const vatPct = 22;
  let amount = e.amount_net != null ? Number(e.amount_net) : null;
  let total = e.amount_gross != null ? Number(e.amount_gross) : null;
  if (amount == null && total != null) {
    amount = Math.round((total / (1 + vatPct / 100)) * 100) / 100;
  }
  if (total == null && amount != null) {
    total = Math.round(amount * (1 + vatPct / 100) * 100) / 100;
  }
  return {
    doc_kind: e.doc_kind || 'act',
    act_number: e.act_number || null,
    act_date: e.act_date || null,
    customer_name: e.customer_name || null,
    customer_inn: e.customer_inn || null,
    amount: amount,
    total_amount: total,
    vat_pct: vatPct,
    expected_amount: amount,
    status: 'signed',
    create_invoice: e.doc_kind === 'invoice' || e.doc_kind === 'upd',
    confidence: e.confidence || 0,
    description: null
  };
}

module.exports = {
  extractOutgoingAct,
  extractFromXml,
  extractActNumber,
  extractBuyerName,
  extractBuyerInn,
  detectDocKind,
  toDraftFields,
  validInn,
  parseSum
};

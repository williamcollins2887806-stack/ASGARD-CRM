'use strict';
/**
 * mimir-research-report.js — сборка отчёта глубокого ресёрча (D-580, WP10).
 *
 * Отчёт «как аналитик»: резюме, таблица поставщиков/источников (название,
 * ссылка, фрагмент, достоверность), проверенные факты (цена/ИНН/контакт),
 * пробелы («не найдено»), рекомендации закупщику, список источников с датой.
 * Без выдуманных данных: только то, что в журнале источников.
 */

function fmtDate(d) {
  if (!d) return '';
  try { return new Date(d).toISOString().slice(0, 10); } catch (_) { return ''; }
}

function mdEsc(s) { return String(s || '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim(); }

/**
 * @param {object} p
 * @param {string} p.topic
 * @param {Array} p.sources — [{id,url,title,domain,kind,reliability,chars}]
 * @param {Array} p.facts — [{text, source}]
 * @param {string[]} p.gaps
 * @param {number} p.verifiedCount
 * @param {number} p.found
 * @param {number} p.read
 * @returns {{markdown:string, summary:string, sources_count:number, tables_count:number}}
 */
function buildReport(p) {
  const x = p || {};
  const sources = Array.isArray(x.sources) ? x.sources : [];
  const facts = Array.isArray(x.facts) ? x.facts : [];
  const gaps = Array.isArray(x.gaps) ? x.gaps : [];
  const okSources = sources.filter((s) => s.status !== 'blocked' && s.status !== '404');
  const draft = [];
  draft.push('# Глубокий ресёрч: ' + String(x.topic || '').slice(0, 200));
  draft.push('');
  draft.push('Дата: ' + fmtDate(new Date()) + ' · источников найдено: ' + (x.found || sources.length)
    + ' · прочитано: ' + (x.read || okSources.length)
    + (x.verifiedCount ? ' · подтверждено ≥2 источниками: ' + x.verifiedCount : '')
    + (x.durationSec ? ' · время: ' + Math.round(x.durationSec / 60) + ' мин' : ''));
  draft.push('');

  // Резюме
  draft.push('## Резюме');
  if (okSources.length) {
    draft.push('- Собрано и прочитано источников: ' + okSources.length + '.');
    const domains = Array.from(new Set(okSources.map((s) => s.domain).filter(Boolean))).slice(0, 10);
    if (domains.length) draft.push('- Домены: ' + domains.join(', ') + '.');
    if (facts.length) draft.push('- Извлечено фактов (цены/контакты/ИНН): ' + facts.length + '.');
    if (x.verifiedCount) draft.push('- Подтверждено вторым источником: ' + x.verifiedCount + ' факт(ов).');
  } else {
    draft.push('- Прочитанных источников нет — данных для вывода недостаточно (см. «Пробелы»).');
  }
  draft.push('');

  // Таблица источников
  draft.push('## Источники');
  if (sources.length) {
    draft.push('| # | Название | Домен | Тип | Достоверность | Ссылка |');
    draft.push('|---|---|---|---|---|---|');
    sources.slice(0, 60).forEach((s, i) => {
      draft.push('| ' + (i + 1) + ' | ' + mdEsc(s.title || '—') + ' | ' + mdEsc(s.domain || '—')
        + ' | ' + mdEsc(s.kind || 'web') + ' | ' + mdEsc(s.reliability || 'secondary')
        + ' | ' + mdEsc(s.url || '—') + ' |');
    });
  } else {
    draft.push('Источников нет.');
  }
  draft.push('');

  // Факты
  draft.push('## Проверенные факты');
  if (facts.length) {
    const seen = new Set();
    let n = 0;
    for (const f of facts) {
      const key = String(f.text || '').toLowerCase().slice(0, 120);
      if (seen.has(key)) continue;
      seen.add(key);
      draft.push('- ' + String(f.text || '').slice(0, 400) + ' — ' + (f.source ? 'источник: ' + String(f.source).slice(0, 120) : 'источник не указан'));
      if (++n >= 40) break;
    }
  } else {
    draft.push('Факты (цены/контакты/ИНН) в прочитанных источниках не выделены.');
  }
  draft.push('');

  // Пробелы
  draft.push('## Пробелы и что не проверено');
  if (gaps.length) gaps.slice(0, 15).forEach((g) => draft.push('- ' + String(g).slice(0, 400)));
  else draft.push('- Существенных пробелов не зафиксировано (но проверяйте актуальность цен и контактов).');
  draft.push('');

  // Рекомендации закупщику
  draft.push('## Рекомендации закупщику');
  draft.push('- Сверьте цену и контакты минимум по двум источникам (сайт производителя + прайс/реестр).');
  draft.push('- Проверьте ИНН контрагента в открытых реестрах (ЕГРЮЛ/ФНС) перед закупкой.');
  draft.push('- Если данных по позиции мало — уточните марку/объём/регион и запустите ресёрч повторно.');
  draft.push('');
  draft.push('_Отчёт собран автоматически по журналу источников. Не являются офертой; проверяйте актуальность._');

  const markdown = draft.join('\n');
  const summary = 'Найдено ' + (x.found || sources.length) + ', прочитано ' + (x.read || okSources.length)
    + (x.verifiedCount ? ', подтверждено ' + x.verifiedCount : '')
    + (facts.length ? ', фактов ' + facts.length : '')
    + (gaps.length ? '; пробелов: ' + gaps.length : '') + '.';

  const tables = sources.length ? 1 : 0;
  return { markdown, summary, sources_count: sources.length, tables_count: tables };
}

module.exports = { buildReport, fmtDate, mdEsc };

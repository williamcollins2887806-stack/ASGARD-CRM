'use strict';

/**
 * Протоколы: официальный бланк — юнит-тесты без БД и без сети.
 *
 * Что защищаем:
 *   • шапка (логотип + реквизиты + линейка) есть в каждом .docx;
 *   • реквизиты не пустые и печатаются теми же строками, что на бланке;
 *   • у каждого шаблона свой заголовок документа — «не все как один»;
 *   • раздел с ролью question печатается как «Вопрос N» с «Решили:»,
 *     а plain — обычным разделом;
 *   • пустые поля шапки не печатаются (не «Секретарь: » без фамилии);
 *   • .docx валиден: Word открывает, теги сбалансированы, картинка объявлена.
 *
 * Запуск: node tests/protocols/letterhead.test.js
 */

const assert = require('assert');
const path = require('path');
const PizZip = require('pizzip');

const ROOT = path.resolve(__dirname, '..', '..');
const letterhead = require(path.join(ROOT, 'src/services/protocol-letterhead'));
const structure = require(path.join(ROOT, 'src/services/protocol-structure'));
const docxSvc = require(path.join(ROOT, 'src/services/protocol-docx'));

let pass = 0;
let fail = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    pass++;
    console.log('  PASS ' + name);
  } catch (e) {
    fail++;
    failures.push({ name, error: e.message });
    console.log('  FAIL ' + name + ' — ' + e.message);
  }
}

function docXml(proto, opts) {
  const buf = docxSvc.buildProtocolDocx(proto, opts);
  return { buf, xml: new PizZip(buf).file('word/document.xml').asText() };
}

const TPL_PROJECT = {
  kind: 'project',
  code: 'project',
  structure_json: {
    letterhead: { doc_title: 'ПРОТОКОЛ СОВЕЩАНИЯ ПО ПРОЕКТУ', agenda_title: 'ВОПРОСЫ СОВЕЩАНИЯ И РЕШЕНИЯ' },
    sections: [
      { key: 'q1', title: 'Актуализация перечня МТР', type: 'list', role: 'question' },
      { key: 'risks', title: 'Проблемы и риски', type: 'list', role: 'plain' }
    ]
  }
};

function sampleContent() {
  const c = structure.skeletonFromTemplate(TPL_PROJECT, { title: 'Ремонт ОП', date: '2026-11-03' });
  c.header.subject = 'Подготовка к ремонту ОП «А»';
  c.header.secretary = 'Данилова Елизавета Олеговна';
  c.header.responsible = 'Яковлев Антон Анатольевич';
  c.participants = [{ name: 'Климакин Дмитрий Владимирович', role: 'и.о. Главного инженера' }];
  c.sections[0].items = [
    { text: 'Сформировать перечень МТР к закупке.', assignee: 'Климакин Д.В.', due: '2026-11-03' }
  ];
  c.sections[1].items = [{ text: 'Сроки поставки ЗИП не определены.' }];
  return c;
}

console.log('\n[бланк] реквизиты и вёрстка');

test('реквизиты печатаются девятью строками бланка', () => {
  const lines = letterhead.requisitesLines(letterhead.FALLBACK);
  assert.strictEqual(lines.length, 9, 'ожидалось 9 строк, получено ' + lines.length);
  assert.ok(lines[0].includes('АСГАРД-Сервис'), 'нет наименования: ' + lines[0]);
  assert.ok(lines.some((l) => l.includes('ИНН / КПП')), 'нет ИНН/КПП');
  assert.ok(lines.some((l) => l.startsWith('р/с ')), 'нет расчётного счёта');
  assert.ok(lines.some((l) => l.startsWith('к/с ')), 'нет корсчёта');
  assert.ok(lines.some((l) => l.startsWith('БИК ')), 'нет БИК');
  assert.ok(lines.some((l) => l.includes('@')), 'нет e-mail');
});

test('пустые реквизиты не превращаются в «р/с » без номера', () => {
  const lines = letterhead.requisitesLines({ name_short: 'ООО «Тест»' });
  assert.deepStrictEqual(lines, ['ООО «Тест»']);
});

test('логотип бланка существует и объявлен с правильными размерами', () => {
  const logo = letterhead.readLogoBinary();
  assert.ok(logo && logo.data.length > 1000, 'файл логотипа не найден');
  const ext = letterhead.logoExtent();
  assert.ok(ext.widthPt > 150 && ext.widthPt < 300, 'ширина логотипа вне бланка: ' + ext.widthPt);
  assert.ok(Math.abs((ext.widthPt / ext.heightPt) - (542 / 331)) < 0.01, 'пропорции искажены');
});

test('дефолты бланка совпадают с утверждённым бланком', () => {
  const f = letterhead.FALLBACK;
  assert.strictEqual(f.inn, '7736244785');
  assert.strictEqual(f.kpp, '770101001');
  assert.strictEqual(f.bank_account, '40702810502260000343');
  assert.strictEqual(f.bank_corr_account, '30101810200000000593');
  assert.strictEqual(f.bank_bic, '044525593');
  assert.ok(f.address.startsWith('105082'), 'адрес не с бланка: ' + f.address);
});

console.log('\n[бланк] шаблоны не «все как один»');

const EXPECTED = {
  negotiation: /ПРОТОКОЛ ПЕРЕГОВОРОВ/,
  project: /ПРОТОКОЛ СОВЕЩАНИЯ ПО ПРОЕКТУ/,
  technical: /ПРОТОКОЛ ТЕХНИЧЕСКОГО СОВЕЩАНИЯ/,
  interview: /ПРОТОКОЛ СОБЕСЕДОВАНИЯ/,
  standup: /ПРОТОКОЛ ПЛАНЁРКИ/,
  department: /ПРОТОКОЛ ОБЩЕГО СОБРАНИЯ/,
  incident: /ПРОТОКОЛ РАЗБОРА ИНЦИДЕНТА/
};

for (const [code, re] of Object.entries(EXPECTED)) {
  test('шаблон «' + code + '» печатает собственный заголовок', () => {
    const lh = structure.letterheadOf({ kind: code, structure_json: {} });
    assert.ok(re.test(lh.doc_title), code + ' → ' + lh.doc_title);
  });
}

test('заголовки шаблонов различаются (не один на всех)', () => {
  const titles = Object.keys(EXPECTED)
    .map((code) => structure.letterheadOf({ kind: code, structure_json: {} }).doc_title);
  const uniq = new Set(titles);
  assert.strictEqual(uniq.size, titles.length, 'дубли заголовков: ' + titles.join(' | '));
});

console.log('\n[бланк] .docx');

const { buf: fullBuf, xml: fullXml } = docXml(
  { title: 'Ремонт ОП', protocol_no: '7/2026', protocol_date: '2026-11-03', content_json: sampleContent() },
  { template: TPL_PROJECT }
);

test('шапка бланка в документе: логотип встроен', () => {
  assert.ok(fullXml.includes('<w:drawing>'), 'нет картинки');
  assert.ok(fullXml.includes(letterhead.LOGO_REL_ID), 'нет ссылки на картинку');
});

test('логотип вложен в пакет и объявлен в Content_Types', () => {
  const zip = new PizZip(fullBuf);
  assert.ok(zip.file(letterhead.LOGO_PART), 'нет ' + letterhead.LOGO_PART);
  const ct = zip.file('[Content_Types].xml').asText();
  assert.ok(ct.includes('image/png'), 'png не объявлен');
  const rels = zip.file('word/_rels/document.xml.rels').asText();
  assert.ok(rels.includes('media/protocol_logo.png'), 'нет связи картинки');
});

test('в документе есть реквизиты компании', () => {
  for (const needle of ['АСГАРД-Сервис', 'ИНН / КПП', 'Альфа-Банк', 'р/с', 'к/с', 'БИК', 'e-mail', 'тел.']) {
    assert.ok(fullXml.includes(needle), 'нет «' + needle + '»');
  }
});

test('линейка под шапкой присутствует', () => {
  assert.ok(fullXml.includes('<w:pBdr>'), 'нет нижней границы шапки');
});

test('заголовок бланка и повестки из шаблона', () => {
  assert.ok(fullXml.includes('ПРОТОКОЛ СОВЕЩАНИЯ ПО ПРОЕКТУ'), 'нет наименования документа');
  assert.ok(fullXml.includes('ВОПРОСЫ СОВЕЩАНИЯ И РЕШЕНИЯ'), 'нет заголовка повестки');
});

test('дата напечатана как «от ДД.ММ.ГГГГ г.»', () => {
  assert.ok(/от 03\.11\.2026 г\./.test(fullXml), 'дата не по форме бланка');
});

test('поля шапки заполнены', () => {
  assert.ok(fullXml.includes('Тема совещания'), 'нет темы');
  assert.ok(fullXml.includes('Секретарь'), 'нет секретаря');
  assert.ok(fullXml.includes('Ответственный за исполнение'), 'нет ответственного');
  assert.ok(fullXml.includes('Данилова Елизавета Олеговна'), 'ФИО секретаря не попало');
});

test('присутствовавшие печатаются с должностью в скобках', () => {
  assert.ok(fullXml.includes('Климакин Дмитрий Владимирович'), 'нет участника');
  assert.ok(fullXml.includes('и.о. Главного инженера'), 'нет должности');
});

test('раздел-question печатается как «Вопрос N» + «Решили:»', () => {
  assert.ok(fullXml.includes('Вопрос 1:'), 'нет нумерации вопроса');
  assert.ok(fullXml.includes('Решили:'), 'нет блока решений');
  assert.ok(fullXml.includes('Ответственный(ые):'), 'нет ответственного пункта');
  assert.ok(/Дедлайн:\s*03\.11\.2026/.test(fullXml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')),
    'дедлайн не в русском формате');
});

test('раздел-plain печатается без «Вопроса»', () => {
  assert.ok(fullXml.includes('Проблемы и риски'), 'нет обычного раздела');
  assert.ok(!fullXml.includes('Вопрос 2:'), 'обычный раздел получил номер вопроса');
});

test('подпись протокола на месте', () => {
  assert.ok(fullXml.includes('Протокол составил:'), 'нет подписи');
});

test('пустые поля шапки не печатаются', () => {
  const c = sampleContent();
  delete c.header.secretary;
  delete c.header.responsible;
  delete c.header.chairman;
  const { xml } = docXml({ title: 'Без полей', protocol_date: '2026-11-03', content_json: c },
    { template: TPL_PROJECT });
  assert.ok(!xml.includes('Секретарь:'), 'напечатано пустое «Секретарь:»');
  assert.ok(!xml.includes('Ответственный за исполнение:'), 'напечатан пустой ответственный');
});

test('шапка печатается даже без файла логотипа', () => {
  const { xml } = docXml({ title: 'Без картинки', protocol_date: '2026-11-03', content_json: sampleContent() },
    { template: TPL_PROJECT, withLogo: false });
  assert.ok(!xml.includes('<w:drawing>'), 'картинка всё равно вставлена');
  assert.ok(xml.includes('ИНН / КПП'), 'реквизиты потеряны вместе с логотипом');
});

test('документ валиден: части на месте и теги сбалансированы', () => {
  const zip = new PizZip(fullBuf);
  for (const n of ['[Content_Types].xml', '_rels/.rels', 'word/document.xml',
    'word/_rels/document.xml.rels', 'word/styles.xml', 'docProps/core.xml', 'docProps/app.xml']) {
    assert.ok(zip.file(n), 'нет части ' + n);
  }
  const pairs = [['<w:p>', '</w:p>'], ['<w:tbl>', '</w:tbl>'], ['<w:tc>', '</w:tc>'], ['<w:tr>', '</w:tr>']];
  for (const [open, close] of pairs) {
    const o = (fullXml.match(new RegExp(open.replace(/[<>/]/g, (c) => '\\' + c), 'g')) || []).length;
    const c = (fullXml.match(new RegExp(close.replace(/[<>/]/g, (c) => '\\' + c), 'g')) || []).length;
    assert.strictEqual(o, c, 'дисбаланс ' + open + ': ' + o + ' vs ' + c);
  }
});

test('управляющие символы в полях шапки вырезаны', () => {
  const c = sampleContent();
  c.header.subject = 'Тема\u0000\u0007 с мусором';
  const { xml } = docXml({ title: 'Т', protocol_date: '2026-11-03', content_json: c }, { template: TPL_PROJECT });
  assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(xml), 'мусор попал в XML');
});

test('role и letterhead переживают скелет шаблона', () => {
  const sk = structure.skeletonFromTemplate(TPL_PROJECT, {});
  const q = sk.sections.find((s) => s.key === 'q1');
  assert.strictEqual(q.role, 'question', 'роль раздела потеряна');
  assert.strictEqual(sk.header.doc_title, 'ПРОТОКОЛ СОВЕЩАНИЯ ПО ПРОЕКТУ', 'наименование документа потеряно');
});

test('подпись темы различается по типам шаблонов', () => {
  const expect = {
    negotiation: 'Предмет переговоров',
    interview: 'Кандидат и вакансия',
    standup: 'Подразделение и дата',
    incident: 'Что произошло',
    department: 'Тема собрания'
  };
  for (const [code, label] of Object.entries(expect)) {
    const got = structure.letterheadOf({ kind: code, structure_json: {} }).subject_label;
    assert.strictEqual(got, label, code + ' → ' + got);
  }
});

test('подпись темы берётся из полей шаблона, а не одна на всех', () => {
  const neg = {
    kind: 'negotiation',
    structure_json: {
      letterhead: { header_fields: [{ key: 'subject', label: 'Предмет переговоров' }] },
      sections: [{ key: 'a', title: 'Договорённости', type: 'list', role: 'question' }]
    }
  };
  assert.strictEqual(structure.letterheadOf(neg).subject_label, 'Предмет переговоров');

  const c = structure.skeletonFromTemplate(neg, { title: 'Переговоры', date: '2026-11-05' });
  c.header.subject = 'Условия поставки по МЛСП';
  c.sections[0].items = [{ text: 'Согласовать две партии.' }];
  const { xml } = docXml({ title: 'Переговоры', protocol_date: '2026-11-05', content_json: c },
    { template: neg });
  assert.ok(xml.includes('Предмет переговоров'), 'метка темы не из шаблона');
  assert.ok(!xml.includes('Тема совещания'), 'напечатана чужая метка');
});

console.log('\n[собеседование] должность и заключение ИИ');

test('вакансия нормализуется из header.vacancy и header.position', () => {
  assert.strictEqual(structure.normalizeContent({ header: { vacancy: 'Инженер ПТО' } }).header.vacancy,
    'Инженер ПТО');
  assert.strictEqual(structure.normalizeContent({ header: { position: 'Мастер' } }).header.vacancy,
    'Мастер');
});

test('вердикт ИИ приводится к трём канонам, в т.ч. из русского ответа', () => {
  assert.strictEqual(structure.normalizeAiReview({ verdict: 'recommend', summary: 'Ок' }).verdict, 'recommend');
  assert.strictEqual(structure.normalizeAiReview({ verdict: 'обсуждаем', summary: 'Нужен этап' }).verdict, 'discuss');
  assert.strictEqual(structure.normalizeAiReview({ verdict: 'отказ', summary: 'Не подходит' }).verdict, 'reject');
  assert.strictEqual(structure.normalizeAiReview({ verdict: 'рекомендую', summary: 'Сильный' }).verdict, 'recommend');
});

test('пустое заключение не хранится (вердикт без обоснования — брак)', () => {
  assert.strictEqual(structure.normalizeAiReview({ verdict: 'recommend' }), null);
  assert.strictEqual(structure.normalizeAiReview(null), null);
  assert.strictEqual(structure.normalizeAiReview({}), null);
});

test('оценка ограничена 0..100 и округляется', () => {
  assert.strictEqual(structure.normalizeAiReview({ verdict: 'discuss', summary: 'x', score: 150 }).score, 100);
  assert.strictEqual(structure.normalizeAiReview({ verdict: 'discuss', summary: 'x', score: -5 }).score, 0);
  assert.strictEqual(structure.normalizeAiReview({ verdict: 'discuss', summary: 'x', score: '72.6' }).score, 73);
  assert.strictEqual(structure.normalizeAiReview({ verdict: 'discuss', summary: 'x', score: 'abc' }).score, null);
});

test('ai_review сохраняется при нормализации контента', () => {
  const c = structure.normalizeContent({
    header: { title: 'Собеседование', vacancy: 'Инженер ПТО' },
    sections: [],
    ai_review: { verdict: 'recommend', score: 88, summary: 'Подходит', strengths: ['Опыт'] }
  });
  assert.ok(c.ai_review, 'заключение потеряно');
  assert.strictEqual(c.ai_review.verdict, 'recommend');
  assert.deepStrictEqual(c.ai_review.strengths, ['Опыт']);
});

test('заключение печатается в .docx отдельным блоком', () => {
  const c = structure.skeletonFromTemplate({
    kind: 'interview',
    structure_json: { sections: [{ key: 'd', title: 'Решение по этапу', type: 'text', role: 'plain' }] }
  }, { title: 'Собеседование', date: '2026-11-16' });
  c.header.vacancy = 'Инженер ПТО';
  c.sections[0].items = [{ text: 'Пригласить на техническое интервью.' }];
  c.ai_review = {
    enabled: true, verdict: 'discuss', score: 72,
    headline: 'Опыт подтверждён',
    summary: 'Восемь лет в ПТО.',
    strengths: ['Исполнительная документация'],
    risks: ['Нет аттестации'],
    questions: ['Когда готов пройти'],
    model: 'test-model'
  };
  const { xml } = docXml({ title: 'Собеседование', protocol_date: '2026-11-16', content_json: c });
  const plain = xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  assert.ok(plain.includes('Рассматриваемая должность'), 'нет должности в шапке');
  assert.ok(plain.includes('Инженер ПТО'), 'нет значения должности');
  assert.ok(plain.includes('ЗАКЛЮЧЕНИЕ ПО КАНДИДАТУ'), 'нет блока заключения');
  assert.ok(plain.includes('Требует обсуждения'), 'вердикт не по-русски');
  assert.ok(plain.includes('72/100'), 'нет оценки');
  assert.ok(plain.includes('Сильные стороны') && plain.includes('Риски'), 'нет списков');
  assert.ok(plain.includes('сформировано ИИ'), 'не указано происхождение вывода');
});

test('без заключения блок вердикта не печатается', () => {
  const c = structure.skeletonFromTemplate({
    kind: 'interview',
    structure_json: { sections: [{ key: 'd', title: 'Решение', type: 'text', role: 'plain' }] }
  }, { title: 'Собеседование', date: '2026-11-16' });
  c.sections[0].items = [{ text: 'Отказ.' }];
  const { xml } = docXml({ title: 'Собеседование', protocol_date: '2026-11-16', content_json: c });
  assert.ok(!xml.includes('ЗАКЛЮЧЕНИЕ ПО КАНДИДАТУ'));
});

console.log('\n[резюме] сверка с рассказом на встрече');

test('резюме и расхождения сохраняются при нормализации', () => {
  const c = structure.normalizeContent({
    header: { title: 'Собеседование', vacancy: 'Инженер ПТО' },
    sections: [],
    ai_review: {
      verdict: 'discuss',
      summary: 'Опыт подтверждён частично.',
      resume_used: true,
      consistency: 'contradiction',
      mismatches: [{
        topic: 'Опыт на шельфе',
        resume: '2020–2023 МЛСП',
        interview: 'сказал, что не работал',
        severity: 'critical',
        comment: 'запросить трудовую книжку'
      }]
    }
  });
  const rv = c.ai_review;
  assert.ok(rv, 'заключение потеряно');
  assert.strictEqual(rv.resume_used, true);
  assert.strictEqual(rv.consistency, 'contradiction');
  assert.strictEqual(rv.mismatches.length, 1);
  assert.strictEqual(rv.mismatches[0].severity, 'critical');
  assert.strictEqual(rv.mismatches[0].resume, '2020–2023 МЛСП');
});

test('статус сверки выводится из важности, если модель его не дала', () => {
  const crit = structure.normalizeAiReview({
    verdict: 'discuss', summary: 'x', resume_used: true,
    mismatches: [{ topic: 'Даты', severity: 'critical', comment: 'не сходится' }]
  });
  assert.strictEqual(crit.consistency, 'contradiction');
  const mild = structure.normalizeAiReview({
    verdict: 'discuss', summary: 'x', resume_used: true,
    mismatches: [{ topic: 'Даты', severity: 'minor', comment: 'уточнить' }]
  });
  assert.strictEqual(mild.consistency, 'gaps');
});

test('мусорные расхождения отбрасываются', () => {
  const rv = structure.normalizeAiReview({
    verdict: 'discuss', summary: 'x', resume_used: true,
    mismatches: [null, {}, '  ', { topic: 'Ок', comment: 'есть' }]
  });
  assert.strictEqual(rv.mismatches.length, 1, 'должна остаться одна осмысленная запись');
});

test('заключение по резюме без расхождений печатает статус, а не пустоту', () => {
  const c = structure.skeletonFromTemplate({
    kind: 'interview',
    structure_json: { sections: [{ key: 'd', title: 'Решение', type: 'text', role: 'plain' }] }
  }, { title: 'Собеседование', date: '2026-11-16' });
  c.sections[0].items = [{ text: 'Ок.' }];
  c.ai_review = {
    enabled: true, verdict: 'recommend', score: 90, summary: 'Совпадает.',
    strengths: [], risks: [], questions: [],
    resume_used: true, consistency: 'match', mismatches: [], model: 'test'
  };
  /* Резюме реально приложено (колонка БД) — тогда статус печатается. */
  const { xml } = docXml(
    {
      title: 'Собеседование',
      protocol_date: '2026-11-16',
      content_json: c,
      resume_text: 'Резюме кандидата: опыт ПТО, аттестация.'
    },
    { template: TPL_PROJECT }
  );
  const plain = xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  assert.ok(plain.includes('Сверка с резюме'), 'нет статуса сверки');
  assert.ok(plain.includes('Расхождений с резюме не найдено'), 'нет текста «не найдено»');
});

test('сверка не печатается, если резюме удалили (флаг остался)', () => {
  const c = structure.skeletonFromTemplate({
    kind: 'interview',
    structure_json: { sections: [{ key: 'd', title: 'Решение', type: 'text', role: 'plain' }] }
  }, { title: 'Собеседование', date: '2026-11-16' });
  c.sections[0].items = [{ text: 'Ок.' }];
  /* Флаг resume_used=true остался в content_json после удаления резюме. */
  c.ai_review = {
    enabled: true, verdict: 'discuss', score: 60, summary: 'Опыт подтверждён.',
    strengths: [], risks: [], questions: [],
    resume_used: true, consistency: 'contradiction',
    mismatches: [{ topic: 'Стаж', resume: '6 лет', interview: '5 лет', severity: 'critical' }],
    model: 'test'
  };
  const { xml } = docXml(
    { title: 'Собеседование', protocol_date: '2026-11-16', content_json: c, resume_text: null },
    { template: TPL_PROJECT }
  );
  assert.ok(!xml.includes('Сверка с резюме'), 'напечатана сверка без резюме');
  assert.ok(!xml.includes('В резюме:'), 'напечатаны цитаты из удалённого резюме');
});

test('без резюме блока сверки нет даже при вердикте', () => {
  const c = structure.skeletonFromTemplate({
    kind: 'interview',
    structure_json: { sections: [{ key: 'd', title: 'Решение', type: 'text', role: 'plain' }] }
  }, { title: 'Собеседование', date: '2026-11-16' });
  c.sections[0].items = [{ text: 'Ок.' }];
  c.ai_review = {
    enabled: true, verdict: 'discuss', score: 50, summary: 'Нужен этап.',
    strengths: [], risks: [], questions: [], model: 'test'
  };
  const { xml } = docXml({ title: 'Собеседование', protocol_date: '2026-11-16', content_json: c });
  assert.ok(!xml.includes('Сверка с резюме'), 'напечатана сверка без резюме');
});

test('toPlainText печатает оба источника расхождения', () => {
  const c = structure.normalizeContent({
    header: { title: 'Собеседование' }, sections: [],
    ai_review: {
      verdict: 'discuss', summary: 'x', resume_used: true, consistency: 'gaps',
      mismatches: [{
        topic: 'Стаж', resume: 'около шести лет', interview: 'сказал пять лет', severity: 'check'
      }]
    }
  });
  const txt = structure.toPlainText(c);
  assert.ok(/Сверка с резюме/.test(txt), 'нет статуса');
  assert.ok(/В резюме: около шести лет/.test(txt), 'нет цитаты из резюме');
  assert.ok(/На встрече: сказал пять лет/.test(txt), 'нет цитаты со встречи');
});

test('в документе нет обвинений кандидата во лжи', () => {
  const c = structure.skeletonFromTemplate({
    kind: 'interview',
    structure_json: { sections: [{ key: 'd', title: 'Решение', type: 'text', role: 'plain' }] }
  }, { title: 'Собеседование', date: '2026-11-16' });
  c.sections[0].items = [{ text: 'Ок.' }];
  c.ai_review = {
    enabled: true, verdict: 'discuss', summary: 'Расхождение по стажу.',
    strengths: [], risks: [], questions: [],
    resume_used: true, consistency: 'contradiction',
    mismatches: [{ topic: 'Стаж', resume: '6 лет', interview: '5 лет', severity: 'check', comment: 'уточнить' }],
    model: 'test'
  };
  const { xml } = docXml({ title: 'Собеседование', protocol_date: '2026-11-16', content_json: c });
  const plain = xml.replace(/<[^>]+>/g, ' ');
  assert.ok(!/врёт|врет|лжец|обманыв|фальсифик/i.test(plain), 'в документе есть обвинение');
});

test('санитайзер убирает обвинения из всех полей заключения', () => {
  const rv = structure.normalizeAiReview({
    verdict: 'discuss',
    summary: 'Кандидат врёт про опыт, фальсификация данных. Лжец и обманывает работодателя.',
    headline: 'Врёт',
    strengths: ['лжец'],
    risks: [],
    questions: ['поддельные документы?'],
    mismatches: [{ topic: 'обман', comment: 'приписал себе опыт', severity: 'critical' }]
  });
  const text = JSON.stringify(rv);
  assert.ok(!structure.hasAccusations(text), 'обвинения остались: ' + text.slice(0, 200));
  /* Замена идёт на уровне предложения — проверяем, что она реально применена. */
  assert.ok(/Сведения требуют проверки/.test(rv.summary), 'замена не сработала');
});

test('санитайзер применяется к участникам, разделам и заголовку (все печатаются)', () => {
  /* Дефект аудита: обвинение утекало в подписанный .docx через
     participants[].role, sections[].title, items[].text, items[].assignee
     и через b.title, который ставится ПОСЛЕ normalizeContent. */
  const c = structure.normalizeContent({
    header: { title: 'Собеседование: кандидат лжец и мошенник' },
    participants: [{ name: 'Иванов И.И.', role: 'интервьюер — лжец, скрыл факт' }],
    sections: [{
      key: 'q',
      title: 'Решения: кандидат обманщик',
      type: 'list',
      role: 'question',
      items: [{ text: 'Кандидат лжец и мошенник', assignee: 'Петров, мошенник' }]
    }]
  });
  assert.ok(!structure.hasAccusations(JSON.stringify(c)), 'обвинение осталось: ' + JSON.stringify(c).slice(0, 300));

  /* Заголовок из opts (b.title в роуте) тоже не должен протащить обвинение. */
  const txt = structure.toPlainText(c, { title: 'Кандидат лжец и мошенник' });
  assert.ok(!structure.hasAccusations(txt), 'обвинение в toPlainText: ' + txt.slice(0, 200));
});

test('санитайзер заменяет обвинительное ПРЕДЛОЖЕНИЕ целиком (без обрубков)', () => {
  /* Новая архитектура: работа на уровне предложения. Причина — пять проходов
     аудита находили новые глагольные формы, а пословная замена ломала
     грамматику («обманывал» → «излагает»). */
  const cases = [
    'Кандидат врёт про опыт. Второе предложение остаётся.',
    'Лжецами таких не назовёшь',
    'Работал с обманщиками',
    'Лгунами были подрядчики',
    'Он обманывал работодателя два года',
    'Кандидат скрыл судимость'
  ];
  for (const input of cases) {
    const out = structure.sanitizeAccusations(input);
    assert.ok(!structure.hasAccusations(out), 'не очищено: «' + input + '» → «' + out + '»');
    /* Никаких обрубков склонений: «проверкиами», «сведенийом» и т.п. */
    assert.ok(!/проверки(?:ами|ом|ам|ах)|сведений(?:ами|ом)/.test(out),
      'обрубок склонения: ' + out);
  }
  /* Нейтральное предложение в том же тексте НЕ должно пострадать. */
  const mixed = structure.sanitizeAccusations('Опыт подтверждён. Кандидат врёт. Аттестация есть.');
  assert.ok(/Опыт подтверждён/.test(mixed), 'потеряно нейтральное предложение');
  assert.ok(/Аттестация есть/.test(mixed), 'потеряно второе нейтральное предложение');
  assert.ok(!structure.hasAccusations(mixed));
});

test('санитайзер ловит все формы «вводить в заблуждение» и причастия', () => {
  /* Дефект аудита: ввела/вводили/вводя/введя и «обманывающий» проходили насквозь,
     а hasAccusations их не видел. */
  const forms = [
    'ввела в заблуждение', 'ввели в заблуждение', 'вводила в заблуждение',
    'вводили в заблуждение', 'вводя в заблуждение', 'ввести в заблуждение',
    'введя в заблуждение', 'обманывающий', 'блефующий', 'скрывающий факт',
    'умалчивающий', 'лгавший', 'солгавший', 'смошенничал'
  ];
  for (const f of forms) {
    const out = structure.sanitizeAccusations(f);
    assert.ok(!structure.hasAccusations(out), 'не очищено: «' + f + '» → «' + out + '»');
  }
});

test('поля шапки тоже проходят санитайзер (они печатаются)', () => {
  /* Дефект аудита: «Должность: Инженер ПТО (кандидат лжец и мошенник)»
     доходила до подписанного .docx через header.vacancy. */
  const c = structure.normalizeContent({
    header: {
      title: 'Собеседование',
      vacancy: 'Инженер ПТО (кандидат лжец и мошенник)',
      subject: 'Ложь в резюме',
      project: 'Объект (фиктивный опыт)'
    },
    sections: []
  });
  const joined = [c.header.vacancy, c.header.subject, c.header.project].join(' ');
  assert.ok(!structure.hasAccusations(joined), 'обвинение в шапке: ' + joined);
  assert.ok(/Инженер ПТО/.test(c.header.vacancy), 'должность потеряна');
});

test('санитайзер не трогает слова, содержащие корень обвинения', () => {
  /* Дефект аудита: границы слова приклеивались вне группировки, и «невралгия»
     превращалась в «неуказывает иные сведения». Теперь границы внутри группы.
     «обманчивый» здесь НЕ проверяется: это законная оценка достоверности, и её
     заменять на «неточные» правильно. */
  const words = [
    'невралгия не мешает работе на высоте',
    'переврал',
    'недоврал',
    'заврался',
    'приврал'
  ];
  for (const w of words) {
    const out = structure.sanitizeAccusations(w);
    assert.strictEqual(out, w, 'слово изменено: «' + w + '» → «' + out + '»');
  }
});

test('санитайзер поля сохраняет должность, вырезая обвинение', () => {
  /* sanitizeField для КОРОТКИХ полей: «Инженер ПТО (кандидат лжец)» должно
     дать «Инженер ПТО», а не нейтральную фразу целиком — должность и есть
     смысл поля. Замена целого предложения годится только для абзаца. */
  const structure2 = require(path.join(ROOT, 'src/services/protocol-sanitize'));
  assert.strictEqual(structure2.sanitizeField('Инженер ПТО (кандидат лжец и мошенник)'), 'Инженер ПТО');
  assert.strictEqual(structure2.sanitizeField('Иванов И.И.'), 'Иванов И.И.');
  assert.strictEqual(structure2.sanitizeField('интервьюер — лжец'), 'интервьюер');
  /* Поле целиком обвинительное — нейтральное значение. */
  assert.strictEqual(structure2.sanitizeField('лжец'), structure2.NEUTRAL);
});

test('санитайзер знает существительное «ложь» и редкие формы', () => {
  const phrases = [
    'Ложь в резюме',
    'Нечестный кандидат',
    'Блефует',
    'Мистификация',
    'Лжесвидетельство',
    'Подтасовка фактов',
    'Исказил сведения',
    'Липовый диплом',
    'Фиктивный опыт'
  ];
  for (const p of phrases) {
    const out = structure.sanitizeAccusations(p);
    assert.ok(!structure.hasAccusations(out), 'не очищено: «' + p + '» → «' + out + '»');
  }
});

test('vacancy и model тоже проходят санитайзер (печатаются в .docx)', () => {
  /* Дефект аудита: «Должность: Инженер ПТО (кандидат лжец и мошенник)»
     доходила до подписанного документа. */
  const rv = structure.normalizeAiReview({
    verdict: 'discuss',
    summary: 'Опыт подтверждён.',
    vacancy: 'Инженер ПТО (кандидат лжец и мошенник)',
    model: 'лжец-модель',
    strengths: [], risks: [], questions: []
  });
  assert.ok(!structure.hasAccusations(rv.vacancy), 'обвинение в vacancy: ' + rv.vacancy);
  assert.ok(!structure.hasAccusations(rv.model), 'обвинение в model: ' + rv.model);
  assert.ok(/Инженер ПТО/.test(rv.vacancy), 'должность потеряна');
});

test('санитайзер закрывает все формы обвинений (лжёт, солгал, лживый, скрыл)', () => {
  const phrases = [
    'Кандидат лжёт про опыт',
    'Лжет про стаж',
    'Солгал про допуски',
    'Лгал про аттестацию',
    'Соврал про увольнение',
    'Лживый кандидат',
    'Лживость вызывает сомнения',
    'Вводит в заблуждение',
    'Скрыл факт увольнения',
    'Умолчал о причинах ухода',
    'Кандидат врёт',
    'Лжец и обманщик',
    'Фальсификация данных',
    'Поддельные документы',
    'Приписал себе опыт'
  ];
  for (const phrase of phrases) {
    const out = structure.sanitizeAccusations(phrase);
    assert.ok(!structure.hasAccusations(out), 'не очищено: «' + phrase + '» → «' + out + '»');
    /* Проверяем и леммы напрямую: детектор не должен быть слепым. */
    assert.ok(!/лжёт|лжет|лгал|солгал|соврал|лжив|лжец|врёт|врет|фальсифик/i.test(out),
      'осталась лемма в «' + out + '»');
  }
});

test('строковая ветка расхождений тоже проходит санитайзер', () => {
  /* Модель иногда возвращает расхождение строкой, а не объектом. Раньше эта
     ветка обходила фильтр, и обвинение сохранялось в БД (дефект аудита). */
  const rv = structure.normalizeAiReview({
    verdict: 'discuss',
    summary: 'Опыт подтверждён.',
    resume_used: true,
    mismatches: ['лжец по сути: врёт про опыт, фальсификация']
  });
  assert.ok(rv, 'заключение потеряно');
  assert.strictEqual(rv.mismatches.length, 1);
  assert.ok(!structure.hasAccusations(JSON.stringify(rv)),
    'обвинение осталось: ' + JSON.stringify(rv.mismatches));
});

test('санитайзер не портит нейтральный текст', () => {
  const clean = 'Опыт подтверждён документами, расхождений не выявлено.';
  assert.strictEqual(structure.sanitizeAccusations(clean), clean);
});

test('в .docx печатается время формирования заключения', () => {
  const c = structure.skeletonFromTemplate({
    kind: 'interview',
    structure_json: { sections: [{ key: 'd', title: 'Решение', type: 'text', role: 'plain' }] }
  }, { title: 'Собеседование', date: '2026-11-16' });
  c.sections[0].items = [{ text: 'Ок.' }];
  c.ai_review = {
    enabled: true, verdict: 'discuss', score: 70, summary: 'Опыт есть.',
    strengths: [], risks: [], questions: [],
    model: 'test-model', generated_at: '2026-11-16T14:09:00.000Z'
  };
  const { xml } = docXml({ title: 'Собеседование', protocol_date: '2026-11-16', content_json: c });
  const plain = xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  assert.ok(/16\.11\.2026/.test(plain), 'нет даты формирования заключения');
  assert.ok(/test-model/.test(plain), 'нет модели');
});

test('обязательное поле «Кто проводил собеседование» не теряется', () => {
  const c = structure.normalizeContent({
    header: { title: 'Собеседование', interviewer: 'Иванейкин Ю.Н.' },
    sections: []
  });
  assert.strictEqual(c.header.interviewer, 'Иванейкин Ю.Н.');
  const { xml } = docXml({ title: 'Собеседование', protocol_date: '2026-11-16', content_json: c });
  assert.ok(xml.includes('Собеседование проводил'), 'поле не напечатано');
  assert.ok(xml.includes('Иванейкин Ю.Н.'), 'значение не напечатано');
});

test('отступы пунктов в пределах полосы набора (нет выезда вправо)', () => {
  const c = structure.skeletonFromTemplate({
    kind: 'project',
    structure_json: {
      sections: [{ key: 'q', title: 'Решения по объекту', type: 'list', role: 'question' }]
    }
  }, { title: 'Проверка отступов', date: '2026-11-16' });
  c.header.subject = 'Тема';
  c.participants = [{ name: 'Иванов Иван Иванович', role: 'инженер' }];
  c.sections[0].items = [
    { text: 'Актуализировать перечень необходимого МТР и сформировать заявку на закупку.'},
    { text: 'Включить в перечень строительные леса и комплекты спецовок.' }
  ];
  const { xml } = docXml({ title: 'Проверка отступов', protocol_date: '2026-11-16', content_json: c });

  const indents = [...xml.matchAll(/<w:ind w:left="(\d+)"/g)].map((m) => Number(m[1]));
  assert.ok(indents.length, 'отступы не найдены');
  /* Полоса набора = 11906 − 993 − 850 = 10063 twips. Отступ больше 1/5 полосы
     означает, что текст выдавило вправо — это брак вёрстки, а не «стиль». */
  const limit = Math.round(10063 / 5);
  for (const v of indents) {
    assert.ok(v <= limit, 'отступ ' + v + ' twips слишком велик (лимит ' + limit + ')');
  }
  /* Регрессия: умножение на 20 давало 6800 twips при indent=340. */
  assert.ok(!indents.includes(6800), 'вернулось умножение indent*20');
});

test('поля шаблона печатаются, а не теряются (заказчик, объект, контрагент)', () => {
  const tpl = {
    kind: 'technical',
    structure_json: {
      letterhead: {
        doc_title: 'ПРОТОКОЛ ТЕХНИЧЕСКОГО СОВЕЩАНИЯ',
        header_fields: [
          { key: 'subject', label: 'Тема совещания' },
          { key: 'project', label: 'Объект' },
          { key: 'customer', label: 'Заказчик' },
          { key: 'secretary', label: 'Секретарь' }
        ]
      },
      sections: [{ key: 'd', title: 'Решения', type: 'list', role: 'question' }]
    }
  };
  const c = structure.skeletonFromTemplate(tpl, { title: 'Приёмка', date: '2026-11-16' });
  c.header.subject = 'Приёмка работ';
  c.header.project = 'МЛСП-2, блок А';
  c.header.customer = 'АО «Нефтегаз-Заказчик»';
  c.header.secretary = 'Иванейкин Ю.Н.';
  c.sections[0].items = [{ text: 'Принять работы по акту.' }];

  const { xml } = docXml({ title: 'Приёмка', protocol_date: '2026-11-16', content_json: c }, { template: tpl });
  const plain = xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  assert.ok(plain.includes('Объект'), 'нет метки «Объект»');
  assert.ok(plain.includes('МЛСП-2, блок А'), 'нет значения объекта');
  assert.ok(plain.includes('Заказчик'), 'нет метки «Заказчик»');
  assert.ok(plain.includes('Нефтегаз-Заказчик'), 'нет значения заказчика');
  assert.ok(plain.includes('Секретарь'), 'нет секретаря');
  /* Поля шаблона не должны задваиваться каноническим списком. */
  const cnt = (plain.match(/Секретарь:/g) || []).length;
  assert.strictEqual(cnt, 1, 'секретарь напечатан ' + cnt + ' раз');
});

test('неканонические поля шаблона сохраняются в content (не стираются)', () => {
  const c = structure.normalizeContent({
    header: {
      title: 'Приёмка',
      project: 'МЛСП-2, блок А',
      customer: 'АО «Нефтегаз-Заказчик»',
      counterparty: 'ООО «Подрядчик»',
      department: 'ПТО'
    },
    sections: []
  });
  assert.strictEqual(c.header.project, 'МЛСП-2, блок А');
  assert.strictEqual(c.header.customer, 'АО «Нефтегаз-Заказчик»');
  assert.strictEqual(c.header.counterparty, 'ООО «Подрядчик»');
  assert.strictEqual(c.header.department, 'ПТО');
});

test('toPlainText печатает вопросы и реквизиты шапки', () => {  const txt = structure.toPlainText(sampleContent());
  assert.ok(/Вопрос 1:/.test(txt), 'нет нумерации вопроса в тексте');
  assert.ok(/Решили:/.test(txt), 'нет «Решили:» в тексте');
  assert.ok(/Дедлайн:/.test(txt), 'нет дедлайна в тексте');
  assert.ok(/Секретарь:/.test(txt), 'нет секретаря в тексте');
});

console.log('\n' + '─'.repeat(60));
if (fail) {
  console.log('ИТОГ: FAIL — ' + fail + ' из ' + (pass + fail));
  for (const f of failures) console.log('  • ' + f.name + ': ' + f.error);
  process.exit(1);
}
console.log('ИТОГ: OK — ' + pass + '/' + pass + ' проверок пройдено');

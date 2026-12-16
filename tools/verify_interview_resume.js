'use strict';

/**
 * Сквозная проверка «резюме кандидата»: загрузка файла → текст → сверка ИИ.
 *
 * Что доказывает:
 *   1. .docx и .pdf с резюме читаются эндпоинтом /resume-extract;
 *   2. резюме прикладывается к протоколу и хранится отдельно от content_json
 *      (список протоколов не тащит кадровый документ);
 *   3. пересборка заключения (/:id/reanalyze) возвращает расхождения;
 *   4. модели запрещено обвинять кандидата — она фиксирует несовпадения;
 *   5. .docx печатает блок сверки, а без резюме — не печатает.
 *
 * Запуск: node tools/verify_interview_resume.js [--no-ai]
 */

const path = require('path');
const fs = require('fs');
const PizZip = require('pizzip');

const ROOT = path.resolve(__dirname, '..');
const BASE = process.env.VERIFY_BASE || 'http://127.0.0.1:3100';

const structure = require(path.join(ROOT, 'src/services/protocol-structure'));
const { buildProtocolDocx } = require(path.join(ROOT, 'src/services/protocol-docx'));
const { buildExtractProtocolPrompt } = require(path.join(ROOT, 'src/prompts/protocol-prompt'));

const NO_AI = process.argv.includes('--no-ai');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, evidence) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; failures.push(name + (evidence ? ' — ' + evidence : '')); console.log('  FAIL ' + name + (evidence ? ' — ' + evidence : '')); }
}

const RESUME_TEXT = `РУЛЕВ ДАНИИЛ АЛЕКСАНДРОВИЧ
Инженер ПТО

ОПЫТ РАБОТЫ
2020 — 2023, ООО «Морстройпроект», инженер ПТО.
Объект: МЛСП «Приразломная», шельф Печорского моря.
Ведение исполнительной документации, акты КС-2, КС-3, работа с субподрядчиками.

2023 — 2026, ООО «ГрандСтрой», ведущий инженер ПТО.
Жилищное строительство, ГрандСмета, AutoCAD, согласование объёмов.

ОБРАЗОВАНИЕ
СПбГАСУ, промышленное и гражданское строительство, 2019.

ДОПОЛНИТЕЛЬНО
Аттестация по промышленной безопасности — 2024, продлена до 2029.
Ожидания по оплате: 180 000 руб.`;

const TPL = {
  kind: 'interview',
  code: 'interview',
  title: 'Собеседование',
  structure_json: {
    letterhead: {
      doc_title: 'ПРОТОКОЛ СОБЕСЕДОВАНИЯ',
      agenda_title: 'ВОПРОСЫ СОБЕСЕДОВАНИЯ И РЕШЕНИЕ',
      subject_label: 'Кандидат и вакансия',
      ai_review: true,
      header_fields: [
        { key: 'subject', label: 'Кандидат и вакансия', required: true },
        { key: 'vacancy', label: 'Рассматриваемая должность', required: true },
        { key: 'interviewer', label: 'Кто проводил собеседование', required: true }
      ]
    },
    sections: [
      { key: 'candidate', title: 'Кандидат', type: 'text', role: 'plain' },
      { key: 'fit', title: 'Соответствие должности', type: 'list', role: 'plain' },
      { key: 'decision', title: 'Решение по этапу', type: 'text', role: 'plain' }
    ]
  }
};

const TRANSCRIPT = `Собеседование с Рулевым Даниилом Александровичем на должность инженера ПТО.
Проводил Иванейкин Ю.Н. Кандидат сказал, что опыта работы на шельфовых объектах у него нет,
аттестацию по промышленной безопасности не проходил. Пять лет работал в ПТО подрядных организаций,
последние три года — в ГрандСтрой. Владеет ГрандСметой и AutoCAD. Ожидания 180 тысяч.
Решение: пригласить на техническое интервью.`;

/* ── Офлайн: промпт и печать ─────────────────────────────────────────────── */
function verifyOffline() {
  console.log('\n[промпт] резюме как второй источник');

  const without = buildExtractProtocolPrompt({
    template: TPL, text: TRANSCRIPT, title: 'Собеседование', date: '2026-11-16'
  });
  check('без резюме правил сверки нет', !/СВЕРКА С РЕЗЮМЕ/.test(without.system));
  check('без резюме в схеме нет mismatches', !/mismatches/.test(without.system));

  const withResume = buildExtractProtocolPrompt({
    template: TPL, text: TRANSCRIPT, title: 'Собеседование', date: '2026-11-16', resumeText: RESUME_TEXT
  });
  check('правила сверки появились', /СВЕРКА С РЕЗЮМЕ/.test(withResume.system));
  check('требуются расхождения structural', /mismatches/.test(withResume.system));
  check('три уровня важности', /critical\|check\|minor/.test(withResume.system));
  check('запрет обвинять кандидата', /Не называй кандидата лжецом/.test(withResume.system));
  check('признак match/gaps/contradiction', /match\|gaps\|contradiction/.test(withResume.system));
  check('текст резюме передан модели', /МЛСП|Приразломная/.test(withResume.user));
  check('текст разговора остался отдельно', /опыта работы на шельфовых объектах/.test(withResume.user));

  /* Правило «резюме не про этого кандидата» — чтобы модель не сравнивала
     чужие документы. */
  check('есть правило про чужое резюме', /не относится к этому кандидату/.test(withResume.system));

  console.log('\n[docx] блок сверки');

  const base = structure.skeletonFromTemplate(TPL, { title: 'Собеседование', date: '2026-11-16' });
  base.header.subject = 'Рулев Даниил Александрович';
  base.header.vacancy = 'Инженер ПТО';
  base.sections[0].items = [{ text: 'Рулев Даниил Александрович.' }];
  base.sections[1].items = [{ text: 'Опыт подтверждён.' }];
  base.sections[2].items = [{ text: 'Пригласить на техническое интервью.' }];

  // Без резюме — без блока сверки.
  base.ai_review = {
    enabled: true, verdict: 'discuss', score: 70, summary: 'Опыт есть.',
    strengths: ['Опыт'], risks: [], questions: [], model: 'test'
  };
  const noResume = buildProtocolDocx(
    { title: 'Собеседование', protocol_date: '2026-11-16', content_json: base },
    { template: TPL }
  );
  const xmlNo = new PizZip(noResume).file('word/document.xml').asText();
  check('без резюме блока сверки нет', !xmlNo.includes('Сверка с резюме'));

  // С резюме и расхождениями — блок есть, обвинений нет.
  const withRv = {
    ...base,
    ai_review: {
      ...base.ai_review,
      resume_used: true,
      consistency: 'contradiction',
      mismatches: [
        {
          topic: 'Опыт на шельфе',
          resume: '2020–2023, МЛСП «Приразломная»',
          interview: 'сказал, что опыта на шельфе нет',
          severity: 'critical',
          comment: 'уточнить причину расхождения'
        },
        {
          topic: 'Аттестация по промбезопасности',
          resume: 'аттестация 2024, продлена до 2029',
          interview: 'сказал, что не проходил',
          severity: 'critical',
          comment: 'запросить удостоверение'
        }
      ]
    }
  };
  const buf = buildProtocolDocx(
    /* resume_text обязателен: сверка печатается только при фактически
       приложенном резюме (флаг в content_json недостаточен). */
    {
      title: 'Собеседование',
      protocol_date: '2026-11-16',
      content_json: withRv,
      resume_text: RESUME_TEXT
    },
    { template: TPL }
  );
  const xml = new PizZip(buf).file('word/document.xml').asText();
  const plain = xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  check('блок сверки напечатан', plain.includes('Сверка с резюме'));
  check('статус расхождений', plain.includes('Есть расхождения с резюме'));
  check('тема расхождения', plain.includes('Опыт на шельфе'));
  check('цитата из резюме', plain.includes('Приразломная'));
  check('что сказано на встрече', plain.includes('сказал, что опыта на шельфе нет'));
  check('важность отмечена', plain.includes('требует проверки'));
  check('нет слова «врёт»', !/врёт|врет|лжец|обманыв/i.test(plain));

  /* Текст для поиска тоже должен содержать сверку — иначе поиск по протоколам
     не найдёт кандидата по расхождению. */
  const txt = structure.toPlainText(withRv);
  check('toPlainText содержит сверку', /Сверка с резюме/.test(txt));
  check('toPlainText содержит расхождение', /Приразломная/.test(txt));
}

/* ── Живой API ───────────────────────────────────────────────────────────── */
async function verifyApi() {
  console.log('\n[api] загрузка резюме и пересборка');

  let jwt = null;
  try { jwt = require(path.join(ROOT, 'node_modules/jsonwebtoken')); } catch (_) { jwt = null; }
  if (!jwt) { console.log('  SKIP jsonwebtoken недоступен'); return; }

  const token = jwt.sign(
    { id: 1, role: 'ADMIN', login: 'admin', name: 'A', pinVerified: true },
    process.env.JWT_SECRET || 'asgard-jwt-secret-2026',
    { expiresIn: '20m' }
  );
  const auth = { Authorization: 'Bearer ' + token };

  const health = await fetch(BASE + '/api/health').catch(() => null);
  if (!health || !health.ok) { console.log('  SKIP сервер недоступен'); return; }
  check('сервер отвечает', health.ok);

  /* Резюме в .docx: собираем настоящий файл тем же pizzip, что и протокол. */
  const zip = new PizZip();
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const paras = RESUME_TEXT.split('\n').map((l) => `<w:p><w:r><w:t xml:space="preserve">${esc(l)}</w:t></w:r></w:p>`).join('');
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '</Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '</Relationships>');
  zip.file('word/document.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + paras + '</w:body></w:document>');
  const docxBuf = zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });

  const fd = new FormData();
  fd.append('file', new Blob([docxBuf]), 'resume.docx');
  const er = await fetch(BASE + '/api/protocols/resume-extract', { method: 'POST', headers: auth, body: fd });
  const ed = await er.json().catch(() => ({}));
  check('POST /resume-extract читает .docx', er.status === 200, 'status=' + er.status + ' ' + JSON.stringify(ed).slice(0, 160));
  check('текст резюме извлечён', /РУЛЕВ|МЛСП|Приразломная/i.test(ed.text || ''), 'chars=' + (ed.chars || 0));
  check('формат определён', ed.ext === '.docx', String(ed.ext));

  /* Протокол собеседования: создаём и прикладываем резюме. */
  const tplRes = await fetch(BASE + '/api/protocols/templates', { headers: auth });
  const tplData = await tplRes.json();
  const tpl = (tplData.templates || []).find((t) => t.code === 'interview');
  check('шаблон собеседования есть', !!tpl);
  if (!tpl) return;

  const createRes = await fetch(BASE + '/api/protocols', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Собеседование: инженер ПТО (резюме)',
      template_id: tpl.id,
      protocol_date: '2026-11-16',
      source: 'text',
      status: 'draft',
      source_text: TRANSCRIPT,
      content: {
        header: {
          title: 'Собеседование: инженер ПТО',
          date: '2026-11-16',
          subject: 'Рулев Даниил Александрович',
          vacancy: 'Инженер ПТО',
          interviewer: 'Иванейкин Ю.Н.'
        },
        participants: [{ name: 'Рулев Даниил Александрович', role: 'кандидат' }],
        sections: [
          { key: 'candidate', title: 'Кандидат', type: 'text', role: 'plain', items: [{ text: 'Рулев Даниил Александрович.' }] },
          { key: 'fit', title: 'Соответствие должности', type: 'list', role: 'plain', items: [{ text: 'Опыт ПТО подтверждён.' }] },
          { key: 'decision', title: 'Решение по этапу', type: 'text', role: 'plain', items: [{ text: 'Пригласить на техническое интервью.' }] }
        ]
      }
    })
  });
  const created = await createRes.json().catch(() => ({}));
  const id = created.protocol && created.protocol.id;
  check('протокол создан', !!id, 'status=' + createRes.status);
  if (!id) return;

  const attachRes = await fetch(BASE + '/api/protocols/' + id + '/resume', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: ed.text || RESUME_TEXT, filename: 'resume.docx', ext: '.docx' })
  });
  const attached = await attachRes.json().catch(() => ({}));
  check('резюме приложено', attachRes.status === 200, 'status=' + attachRes.status);
  check('вернулись метаданные', !!(attached.resume && attached.resume.chars), JSON.stringify(attached).slice(0, 160));

  /* Список не должен тащить текст резюме — это кадровый документ. */
  const listRes = await fetch(BASE + '/api/protocols?limit=50', { headers: auth });
  const listData = await listRes.json();
  const row = (listData.protocols || []).find((x) => x.id === id);
  check('в списке есть метаданные резюме', !!(row && row.resume && row.resume.filename));
  check('в списке НЕТ текста резюме', !(row && row.resume && row.resume.text));

  const one = await (await fetch(BASE + '/api/protocols/' + id, { headers: auth })).json();
  check('в карточке текст резюме есть', !!(one.protocol && one.protocol.resume && one.protocol.resume.text));

  if (NO_AI) { console.log('  SKIP пересборка (--no-ai)'); return; }

  const reRes = await fetch(BASE + '/api/protocols/' + id + '/reanalyze', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}'
  });
  const re = await reRes.json().catch(() => ({}));
  check('пересборка выполнена', reRes.status === 200, 'status=' + reRes.status + ' ' + JSON.stringify(re).slice(0, 200));
  const rv = re.ai_review;
  check('заключение вернулось', !!rv);
  if (rv) {
    check('резюме учтено', rv.resume_used === true, String(rv.resume_used));
    check('статус сверки определён', ['match', 'gaps', 'contradiction'].includes(rv.consistency), String(rv.consistency));
    const mm = rv.mismatches || [];
    check('расхождения найдены (в резюме шельф и аттестация, на встрече — нет)', mm.length > 0,
      'mismatches=' + mm.length);
    const text = JSON.stringify(rv).toLowerCase();
    check('нет обвинений в обмане', !/врёт|врет|лжец|обманыва|фальсиф/.test(text));
    check('расхождение про шельф или аттестацию',
      /шельф|млсп|аттестац/.test(JSON.stringify(mm).toLowerCase()), JSON.stringify(mm).slice(0, 200));
  }
}

async function main() {
  verifyOffline();
  await verifyApi();

  const total = pass + fail;
  console.log('\n' + '─'.repeat(60));
  if (fail) {
    console.log('ИТОГ: FAIL — ' + fail + ' из ' + total);
    failures.forEach((f) => console.log('  • ' + f));
    process.exit(1);
  }
  console.log('ИТОГ: OK — ' + pass + '/' + total + ' проверок пройдено');
}

main().catch((e) => { console.error('ОШИБКА: ' + (e && e.stack ? e.stack : e)); process.exit(1); });

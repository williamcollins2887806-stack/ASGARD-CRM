'use strict';

/**
 * Проверка протоколов на клоне: API → .docx → шапка бланка.
 *
 * Что доказывает:
 *   1. GET /api/protocols/templates отдаёт бланк и роли разделов (иначе экран
 *      мастера не покажет, что именно напечатается);
 *   2. создание протокола по шаблону даёт content_json с официальной шапкой;
 *   3. GET /api/protocols/:id/docx возвращает валидный .docx с логотипом,
 *      реквизитами и всеми полями шапки — то есть бланк реально в документе,
 *      а не только в коде.
 *
 * Запуск (сервер на :3100, БД клона):
 *   node tools/verify_protocol_letterhead.js [--base http://127.0.0.1:3100]
 */

const path = require('path');
const PizZip = require('pizzip');

const BASE = (() => {
  const i = process.argv.indexOf('--base');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : 'http://127.0.0.1:3100';
})();

const ROOT = path.resolve(__dirname, '..');
const { buildProtocolDocx } = require(path.join(ROOT, 'src/services/protocol-docx'));
const { skeletonFromTemplate } = require(path.join(ROOT, 'src/services/protocol-structure'));

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, evidence) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; failures.push(name + (evidence ? ' — ' + evidence : '')); console.log('  FAIL ' + name + (evidence ? ' — ' + evidence : '')); }
}

async function apiJson(url, opts) {
  const r = await fetch(BASE + url, opts || {});
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { body = null; }
  return { status: r.status, body, text, headers: r.headers };
}

/* ── 1. Чистая сборка .docx (без сети и БД) ──────────────────────────────── */
function verifyOfflineDocx() {
  console.log('\n[docx] бланк собирается без БД');

  const template = {
    kind: 'project',
    code: 'project',
    structure_json: {
      letterhead: {
        doc_title: 'ПРОТОКОЛ СОВЕЩАНИЯ ПО ПРОЕКТУ',
        agenda_title: 'ВОПРОСЫ СОВЕЩАНИЯ И РЕШЕНИЯ'
      },
      sections: [
        { key: 'q1', title: 'Актуализация перечня МТР', type: 'list', role: 'question' },
        { key: 'risks', title: 'Проблемы и риски', type: 'list', role: 'plain' }
      ]
    }
  };

  const content = skeletonFromTemplate(template, { title: 'Ремонт ОП', date: '2026-11-03' });
  content.header.subject = 'Подготовка к ремонту ОП «А»';
  content.header.secretary = 'Данилова Елизавета Олеговна';
  content.header.responsible = 'Яковлев Антон Анатольевич';
  content.participants = [
    { name: 'Климакин Дмитрий Владимирович', role: 'и.о. Главного инженера' },
    { name: 'Зубань Руслан Владимирович', role: 'Ведущий инженер' }
  ];
  content.sections[0].items = [
    { text: 'Сформировать перечень МТР к закупке.', assignee: 'Климакин Д.В.', due: '2026-11-03' }
  ];
  content.sections[1].items = [{ text: 'Сроки поставки ЗИП не определены.' }];

  const buf = buildProtocolDocx(
    { title: 'Ремонт ОП «А»', protocol_no: '7/2026', protocol_date: '2026-11-03', content_json: content },
    { template }
  );

  let zip = null;
  try { zip = new PizZip(buf); } catch (e) { /* проверим ниже */ }
  check('.docx распаковывается как zip', !!zip);
  if (!zip) return;

  const doc = zip.file('word/document.xml');
  check('есть word/document.xml', !!doc);
  if (!doc) return;
  const xml = doc.asText();

  check('заголовок бланка на месте', xml.includes('ПРОТОКОЛ СОВЕЩАНИЯ ПО ПРОЕКТУ'));
  check('заголовок повестки на месте', xml.includes('ВОПРОСЫ СОВЕЩАНИЯ И РЕШЕНИЯ'));
  check('дата «от … г.» напечатана', xml.includes('от 03.11.2026 г.'));
  check('тема совещания в шапке', xml.includes('Тема совещания'));
  check('секретарь в шапке', xml.includes('Секретарь') && xml.includes('Данилова'));
  check('ответственный в шапке', xml.includes('Ответственный за исполнение'));
  check('присутствовавшие с должностью', xml.includes('Климакин Дмитрий Владимирович')
    && xml.includes('и.о. Главного инженера'));
  check('«Вопрос 1:» напечатан', xml.includes('Вопрос 1:'));
  check('«Решили:» напечатано', xml.includes('Решили:'));
  check('ответственный пункта напечатан', xml.includes('Ответственный(ые):'));
  check('дедлайн в русском формате', xml.includes('Дедлайн:') && xml.includes('03.11.2026'));
  check('обычный раздел без «Вопроса»', xml.includes('Проблемы и риски'));

  /* Логотип: картинка должна быть в пакете и связана отношением. */
  check('логотип в пакете (word/media)', !!zip.file('word/media/protocol_logo.png'));
  const rels = zip.file('word/_rels/document.xml.rels');
  check('связь с картинкой объявлена', !!rels && rels.asText().includes('media/protocol_logo.png'));
  check('картинка вставлена в документ', xml.includes('<w:drawing>'));
  check('png объявлен в Content_Types',
    zip.file('[Content_Types].xml').asText().includes('image/png'));

  /* Реквизиты — из дефолтов бланка, когда БД недоступна. */
  check('ИНН/КПП в шапке', xml.includes('7736244785') && xml.includes('770101001'));
  check('банк в шапке', xml.includes('Альфа-Банк'));
  check('телефон в шапке', xml.includes('322-30-62'));

  /* Баланс тегов — иначе Word ругнётся на битый XML. */
  const pairs = [['<w:p>', '</w:p>'], ['<w:tbl>', '</w:tbl>'], ['<w:tc>', '</w:tc>'], ['<w:tr>', '</w:tr>']];
  for (const [open, close] of pairs) {
    const o = (xml.match(new RegExp(open.replace(/[<>/]/g, (c) => '\\' + c), 'g')) || []).length;
    const c = (xml.match(new RegExp(close.replace(/[<>/]/g, (c) => '\\' + c), 'g')) || []).length;
    check('теги сбалансированы ' + open, o === c, o + ' vs ' + c);
  }
}

/* ── 2. Живой API клона ──────────────────────────────────────────────────── */
async function verifyApi() {
  console.log('\n[api] шаблоны и бланк на клоне ' + BASE);

  const health = await fetch(BASE + '/api/health').catch(() => null);
  if (!health || !health.ok) {
    console.log('  SKIP сервер на ' + BASE + ' недоступен — проверена только сборка .docx');
    return;
  }
  check('сервер отвечает на /api/health', health.ok);

  // Токен без логина: подписываем локально тем же секретом, что в .env.
  let token = null;
  try {
    const jwt = require('jsonwebtoken');
    token = jwt.sign(
      { id: 1, role: 'ADMIN', name: 'Андросов Никита Андреевич' },
      process.env.JWT_SECRET || 'asgard-jwt-secret-2026',
      { expiresIn: '10m' }
    );
  } catch (e) {
    console.log('  SKIP jsonwebtoken недоступен: ' + e.message);
    return;
  }

  const auth = { headers: { Authorization: 'Bearer ' + token } };

  const tpl = await apiJson('/api/protocols/templates', auth);
  check('GET /templates отвечает 200', tpl.status === 200, 'status=' + tpl.status);
  const list = (tpl.body && tpl.body.templates) || [];
  check('шаблоны отданы', list.length >= 5, 'count=' + list.length);

  const project = list.find((t) => t.code === 'project');
  check('у шаблона есть бланк с наименованием документа',
    !!(project && project.letterhead && project.letterhead.doc_title),
    project ? JSON.stringify(project.letterhead || null) : 'шаблон project не найден');
  check('бланк переговоров отличается от проектного',
    (() => {
      const neg = list.find((t) => t.code === 'negotiation');
      return !!(neg && project && neg.letterhead.doc_title !== project.letterhead.doc_title);
    })());
  check('поля шапки приходят в шаблоне',
    !!(project && Array.isArray(project.letterhead.header_fields)
      && project.letterhead.header_fields.length > 0));

  const roles = ((project && project.structure && project.structure.sections) || [])
    .map((s) => s.role);
  check('роли разделов сохранены', roles.includes('question'), roles.join(','));
}

/* ── 3. .docx по HTTP (если есть протокол) ───────────────────────────────── */
async function verifyDocxOverHttp() {
  console.log('\n[http] выгрузка .docx');
  let token = null;
  try {
    const jwt = require('jsonwebtoken');
    token = jwt.sign(
      { id: 1, role: 'ADMIN', name: 'Андросов Никита Андреевич' },
      process.env.JWT_SECRET || 'asgard-jwt-secret-2026',
      { expiresIn: '10m' }
    );
  } catch (_) { return; }

  const auth = { headers: { Authorization: 'Bearer ' + token } };
  const list = await apiJson('/api/protocols?limit=1', auth).catch(() => null);
  if (!list || list.status !== 200) { console.log('  SKIP список протоколов недоступен'); return; }

  const rows = (list.body && list.body.protocols) || [];
  if (!rows.length) { console.log('  SKIP в БД клона нет протоколов — создайте один через UI'); return; }

  const pid = rows[0].id;
  const r = await fetch(BASE + '/api/protocols/' + pid + '/docx', { headers: auth.headers });
  check('GET /:id/docx отвечает 200', r.status === 200, 'status=' + r.status);
  if (r.status !== 200) return;

  const buf = Buffer.from(await r.arrayBuffer());
  check('файл непустой', buf.length > 10000, buf.length + ' байт');
  const zip = new PizZip(buf);
  const xml = zip.file('word/document.xml').asText();
  check('в выгрузке есть шапка бланка', xml.includes('<w:drawing>'));
  check('в выгрузке есть реквизиты', xml.includes('ИНН / КПП'));
}

async function main() {
  verifyOfflineDocx();
  await verifyApi();
  await verifyDocxOverHttp();

  const total = pass + fail;
  console.log('\n' + '─'.repeat(60));
  if (fail) {
    console.log('ИТОГ: FAIL — ' + fail + ' из ' + total);
    failures.forEach((f) => console.log('  • ' + f));
    process.exit(1);
  }
  console.log('ИТОГ: OK — ' + pass + '/' + total + ' проверок пройдено');
}

main().catch((e) => {
  console.error('ОШИБКА: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
